"""Lazy WebSocket relay hub for allow-listed WLED controllers."""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import time
from collections.abc import Callable, Iterable
from typing import Any

from .const import (
    DEFAULT_MAX_FPS,
    HTTP_TIMEOUT_SECONDS,
    IDLE_DISCONNECT_SECONDS,
    MAX_FPS,
    MIN_FPS,
    WS_HEARTBEAT_SECONDS,
    WS_RECEIVE_TIMEOUT_SECONDS,
)
from .validation import is_host_allowed, normalize_host

_LOGGER = logging.getLogger(__name__)

# aiohttp WSMsgType integer values (kept standalone for stdlib unit tests)
_WS_MSG_TEXT = 1
_WS_MSG_BINARY = 2
_WS_MSG_CLOSED = 257
_WS_MSG_ERROR = 258
_WS_MSG_CLOSING = 256


def _clamp_fps(value: int) -> int:
    try:
        fps = int(value)
    except (TypeError, ValueError):
        fps = DEFAULT_MAX_FPS
    return max(MIN_FPS, min(MAX_FPS, fps))


def parse_live_frame(data: bytes) -> dict[str, Any] | None:
    """Parse a WLED binary live frame ('L', ver, RGB...).

    Supports v1 (2-byte header) and v2 (4-byte header).
    """
    if not isinstance(data, (bytes, bytearray)) or len(data) < 5 or data[0] != 0x4C:
        return None
    ver = int(data[1])
    offset = 4 if ver == 2 else 2
    if len(data) <= offset:
        return None
    payload = bytes(data[offset:])
    return {
        "kind": "frame",
        "ver": ver,
        "offset": offset,
        "b64": base64.b64encode(payload).decode("ascii"),
    }


class WledHostRelay:
    """Single shared upstream WebSocket connection to one WLED controller."""

    def __init__(
        self,
        session: Any,
        host: str,
        max_fps: int = DEFAULT_MAX_FPS,
        idle_disconnect_seconds: float = IDLE_DISCONNECT_SECONDS,
        loop: asyncio.AbstractEventLoop | None = None,
    ) -> None:
        self._session = session
        self.host = host
        self.max_fps = _clamp_fps(max_fps)
        self._idle_disconnect_seconds = idle_disconnect_seconds
        self._loop = loop

        self._subscribers: set[Callable[[dict[str, Any]], None]] = set()
        self._task: asyncio.Task[None] | None = None
        self._idle_handle: asyncio.TimerHandle | None = None
        self._ws: Any = None
        self._closing = False

        self._last_state: dict[str, Any] | None = None
        self._last_info: dict[str, Any] | None = None
        self._last_status: str = "disconnected"
        self._last_frame_sent_mono: float = 0.0
        self._lv_active: bool = False

    def _get_loop(self) -> asyncio.AbstractEventLoop:
        if self._loop is None:
            self._loop = asyncio.get_running_loop()
        return self._loop

    def _broadcast(self, event: dict[str, Any]) -> None:
        for cb in list(self._subscribers):
            try:
                cb(event)
            except Exception:  # noqa: BLE001
                _LOGGER.exception("Subscriber callback failed for WLED %s", self.host)

    def _set_status(self, status: str) -> None:
        if status != self._last_status:
            self._last_status = status
            self._broadcast({"kind": "status", "status": status})

    def subscribe(self, callback: Callable[[dict[str, Any]], None]) -> Callable[[], None]:
        """Add a subscriber and lazily start the upstream WebSocket."""
        self._cancel_idle_stop()
        self._subscribers.add(callback)

        # Replay cached state/status immediately to the new subscriber
        try:
            callback({"kind": "status", "status": self._last_status})
            if self._last_state is not None or self._last_info is not None:
                callback(
                    {
                        "kind": "state",
                        "state": self._last_state,
                        "info": self._last_info,
                    }
                )
        except Exception:  # noqa: BLE001
            _LOGGER.exception("Initial replay callback failed for WLED %s", self.host)

        if self._task is None or self._task.done():
            self._closing = False
            self._task = self._get_loop().create_task(self._run_loop())

        def _unsubscribe() -> None:
            self._subscribers.discard(callback)
            if not self._subscribers:
                self._schedule_idle_stop()

        return _unsubscribe

    def _cancel_idle_stop(self) -> None:
        if self._idle_handle is not None:
            self._idle_handle.cancel()
            self._idle_handle = None

    def _schedule_idle_stop(self) -> None:
        self._cancel_idle_stop()
        loop = self._get_loop()
        if self._idle_disconnect_seconds <= 0:
            loop.create_task(self.async_stop())
            return
        self._idle_handle = loop.call_later(
            self._idle_disconnect_seconds,
            lambda: loop.create_task(self.async_stop_if_idle()),
        )

    async def async_stop_if_idle(self) -> None:
        """Stop upstream relay only if still without subscribers."""
        self._idle_handle = None
        if not self._subscribers:
            await self.async_stop()

    async def async_stop(self) -> None:
        """Send {"lv": false} and close the upstream WebSocket cleanly."""
        self._cancel_idle_stop()
        self._closing = True
        ws = self._ws
        if ws is not None and not ws.closed:
            try:
                await ws.send_str('{"lv":false}')
            except Exception:  # noqa: BLE001
                pass
            try:
                await ws.close()
            except Exception:  # noqa: BLE001
                pass
        task = self._task
        self._task = None
        if task is not None and not task.done():
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
        self._set_status("disconnected")

    async def _set_lv(self, enabled: bool) -> None:
        ws = self._ws
        if ws is None or ws.closed:
            self._lv_active = False
            return
        if enabled == self._lv_active:
            return
        try:
            await ws.send_str('{"lv":true}' if enabled else '{"lv":false}')
            self._lv_active = enabled
        except Exception:  # noqa: BLE001
            pass

    def _schedule_lv(self, enabled: bool) -> None:
        if self._ws is None or self._ws.closed or enabled == self._lv_active:
            return
        self._get_loop().create_task(self._set_lv(enabled))

    def _handle_text_message(self, text: str) -> None:
        try:
            payload = json.loads(text)
        except json.JSONDecodeError:
            return
        if not isinstance(payload, dict):
            return
        updated = False
        if isinstance(payload.get("state"), dict):
            self._last_state = payload["state"]
            updated = True
        elif isinstance(payload.get("on"), bool) and isinstance(payload.get("seg"), list):
            self._last_state = payload
            updated = True
        if isinstance(payload.get("info"), dict):
            self._last_info = payload["info"]
            updated = True
        if updated:
            if isinstance(self._last_state, dict) and isinstance(self._last_state.get("on"), bool):
                self._schedule_lv(self._last_state["on"])
            self._broadcast(
                {
                    "kind": "state",
                    "state": self._last_state,
                    "info": self._last_info,
                }
            )

    def _handle_binary_message(self, data: bytes) -> None:
        # Drop residual black frames while controller reports OFF
        if isinstance(self._last_state, dict) and self._last_state.get("on") is False:
            return
        min_interval = 1.0 / float(max(1, self.max_fps))
        now = time.monotonic()
        if (now - self._last_frame_sent_mono) < min_interval:
            return
        frame = parse_live_frame(data)
        if frame is None:
            return
        self._last_frame_sent_mono = now
        self._broadcast(frame)

    async def _run_loop(self) -> None:
        backoff = 1.0
        url = f"ws://{self.host}/ws"
        try:
            while not self._closing and self._subscribers:
                self._set_status("connecting")
                try:
                    async with self._session.ws_connect(
                        url,
                        heartbeat=WS_HEARTBEAT_SECONDS,
                        receive_timeout=WS_RECEIVE_TIMEOUT_SECONDS,
                    ) as ws:
                        self._ws = ws
                        self._lv_active = False
                        backoff = 1.0
                        # Only enable live stream immediately if last known state is ON
                        if isinstance(self._last_state, dict) and self._last_state.get("on") is True:
                            await self._set_lv(True)
                        self._set_status("connected")

                        async for msg in ws:
                            if self._closing or not self._subscribers:
                                break
                            if msg.type == _WS_MSG_TEXT:
                                self._handle_text_message(msg.data)
                            elif msg.type == _WS_MSG_BINARY:
                                self._handle_binary_message(msg.data)
                            elif msg.type in (_WS_MSG_CLOSED, _WS_MSG_CLOSING, _WS_MSG_ERROR):
                                break
                except asyncio.CancelledError:
                    raise
                except Exception as err:  # noqa: BLE001
                    _LOGGER.debug("WLED relay %s error: %s", self.host, err)
                finally:
                    ws = self._ws
                    self._ws = None
                    self._lv_active = False
                    if ws is not None and not ws.closed:
                        try:
                            await ws.send_str('{"lv":false}')
                        except Exception:  # noqa: BLE001
                            pass
                        try:
                            await ws.close()
                        except Exception:  # noqa: BLE001
                            pass

                if self._closing or not self._subscribers:
                    break
                self._set_status("reconnecting")
                await asyncio.sleep(backoff)
                backoff = min(5.0, backoff * 2.0)
        except asyncio.CancelledError:
            pass
        finally:
            self._set_status("disconnected")


class WledLiveHub:
    """Manages allow-listed WLED relays and strict HTTP passthrough."""

    def __init__(
        self,
        session: Any,
        allowed_hosts: Iterable[str],
        max_fps: int = DEFAULT_MAX_FPS,
        idle_disconnect_seconds: float = IDLE_DISCONNECT_SECONDS,
    ) -> None:
        self._session = session
        self._allowed_hosts: list[str] = [
            norm for h in allowed_hosts if (norm := normalize_host(h)) is not None
        ]
        self._max_fps = _clamp_fps(max_fps)
        self._idle_disconnect_seconds = idle_disconnect_seconds
        self._relays: dict[str, WledHostRelay] = {}

    @property
    def allowed_hosts(self) -> list[str]:
        return list(self._allowed_hosts)

    @property
    def max_fps(self) -> int:
        return self._max_fps

    def _require_allowed(self, host: str) -> str:
        allowed = is_host_allowed(host, self._allowed_hosts)
        if allowed is None:
            raise PermissionError(f"Host not allowed: {host}")
        return allowed

    async def _http_get_json(self, url: str, allow_404: bool = False) -> Any:
        try:
            async with self._session.get(url, timeout=HTTP_TIMEOUT_SECONDS) as resp:
                if allow_404 and resp.status == 404:
                    return None
                if resp.status >= 400:
                    raise RuntimeError(f"HTTP {resp.status} for {url}")
                return await resp.json(content_type=None)
        except asyncio.TimeoutError as err:
            raise RuntimeError(f"Timeout for {url}") from err

    async def async_fetch_metadata(self, host: str) -> dict[str, Any]:
        """Fetch /ledmap.json, /json/info, /json/state, and /presets.json."""
        target = self._require_allowed(host)
        base = f"http://{target}"

        results = await asyncio.gather(
            self._http_get_json(f"{base}/ledmap.json", allow_404=True),
            self._http_get_json(f"{base}/json/info"),
            self._http_get_json(f"{base}/json/state"),
            self._http_get_json(f"{base}/presets.json", allow_404=True),
            return_exceptions=True,
        )
        ledmap_res, info_res, state_res, presets_res = results

        # Require at least info or state to succeed
        if isinstance(info_res, Exception) and isinstance(state_res, Exception):
            raise RuntimeError(f"Unable to reach WLED {target}: {info_res}")

        ledmap = None
        if not isinstance(ledmap_res, Exception) and isinstance(ledmap_res, dict):
            raw_map = ledmap_res.get("map")
            if isinstance(raw_map, list):
                ledmap = [int(v) for v in raw_map if isinstance(v, (int, float)) and v >= 0]

        return {
            "host": target,
            "ledmap": ledmap,
            "info": None if isinstance(info_res, Exception) else info_res,
            "state": None if isinstance(state_res, Exception) else state_res,
            "presets": {} if isinstance(presets_res, Exception) or not isinstance(presets_res, dict) else presets_res,
        }

    async def async_set_state(self, host: str, state_patch: dict[str, Any]) -> Any:
        """POST JSON state patch strictly to /json/state on an allow-listed host."""
        target = self._require_allowed(host)
        if not isinstance(state_patch, dict):
            raise ValueError("state must be a dict")
        url = f"http://{target}/json/state"
        async with self._session.post(
            url, json=state_patch, timeout=HTTP_TIMEOUT_SECONDS
        ) as resp:
            if resp.status >= 400:
                raise RuntimeError(f"HTTP {resp.status} for {url}")
            try:
                return await resp.json(content_type=None)
            except Exception:  # noqa: BLE001
                return {"success": True}

    def subscribe(
        self, host: str, callback: Callable[[dict[str, Any]], None]
    ) -> Callable[[], None]:
        """Subscribe to live WS events for an allow-listed WLED host."""
        target = self._require_allowed(host)
        relay = self._relays.get(target)
        if relay is None:
            relay = WledHostRelay(
                self._session,
                target,
                max_fps=self._max_fps,
                idle_disconnect_seconds=self._idle_disconnect_seconds,
            )
            self._relays[target] = relay
        return relay.subscribe(callback)

    async def async_update_config(
        self, allowed_hosts: Iterable[str], max_fps: int
    ) -> None:
        """Update allow-list and FPS cap, stopping relays for removed hosts."""
        new_hosts = [
            norm for h in allowed_hosts if (norm := normalize_host(h)) is not None
        ]
        self._allowed_hosts = new_hosts
        self._max_fps = _clamp_fps(max_fps)

        allowed_set = set(new_hosts)
        to_stop: list[WledHostRelay] = []
        for host, relay in list(self._relays.items()):
            if host not in allowed_set:
                to_stop.append(self._relays.pop(host))
            else:
                relay.max_fps = self._max_fps

        if to_stop:
            await asyncio.gather(*(r.async_stop() for r in to_stop), return_exceptions=True)

    async def async_shutdown(self) -> None:
        """Stop all active relays."""
        relays = list(self._relays.values())
        self._relays.clear()
        if relays:
            await asyncio.gather(*(r.async_stop() for r in relays), return_exceptions=True)
