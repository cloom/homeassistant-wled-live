"""Unit tests for custom_components.wled_live and bundled examples."""

from __future__ import annotations

import asyncio
import base64
import json
import sys
import types
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

PKG_DIR = ROOT / "custom_components" / "wled_live"
pkg = types.ModuleType("custom_components.wled_live")
pkg.__path__ = [str(PKG_DIR)]
sys.modules.setdefault("custom_components", types.ModuleType("custom_components"))
sys.modules["custom_components.wled_live"] = pkg

from custom_components.wled_live.const import DEFAULT_ALLOWED_HOSTS  # noqa: E402
from custom_components.wled_live.hub import (  # noqa: E402
    _WS_MSG_BINARY,
    _WS_MSG_TEXT,
    WledHostRelay,
    WledLiveHub,
    parse_live_frame,
)
from custom_components.wled_live.validation import (  # noqa: E402
    is_host_allowed,
    normalize_host,
    parse_allowed_hosts,
)


class _FakeMsg:
    def __init__(self, msg_type: int, data):
        self.type = msg_type
        self.data = data


class _FakeWS:
    def __init__(self, messages: list[_FakeMsg], gate: asyncio.Event):
        self.messages = messages
        self.gate = gate
        self.sent: list[str] = []
        self.closed = False
        self._idx = 0

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        self.closed = True
        return False

    async def send_str(self, data: str):
        self.sent.append(data)

    async def close(self):
        self.closed = True
        self.gate.set()

    def __aiter__(self):
        return self

    async def __anext__(self):
        if self._idx < len(self.messages):
            msg = self.messages[self._idx]
            self._idx += 1
            return msg
        await self.gate.wait()
        raise StopAsyncIteration


class _FakeResp:
    def __init__(self, status: int, body):
        self.status = status
        self._body = body

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        return False

    async def json(self, content_type=None):
        return self._body


class _FakeSession:
    def __init__(self, ws_messages: list[_FakeMsg] | None = None):
        self.ws_messages = ws_messages or []
        self.ws_connect_count = 0
        self.ws_instances: list[_FakeWS] = []
        self.get_calls: list[str] = []
        self.post_calls: list[tuple[str, dict]] = []

    def ws_connect(self, url: str, heartbeat=None, receive_timeout=None):
        self.ws_connect_count += 1
        gate = asyncio.Event()
        ws = _FakeWS(self.ws_messages, gate)
        self.ws_instances.append(ws)
        return ws

    def get(self, url: str, timeout=None):
        self.get_calls.append(url)
        if url.endswith("/ledmap.json"):
            return _FakeResp(404, {})
        if url.endswith("/json/info"):
            return _FakeResp(200, {"name": "DemoWLED", "ver": "0.14.4"})
        if url.endswith("/json/state"):
            return _FakeResp(200, {"on": True, "bri": 128, "seg": []})
        if url.endswith("/presets.json"):
            return _FakeResp(200, {"1": {"n": "Preset 1"}})
        return _FakeResp(404, {})

    def post(self, url: str, json=None, timeout=None):
        self.post_calls.append((url, json))
        return _FakeResp(200, {"success": True})


class TestValidation(unittest.TestCase):
    def test_default_hosts_empty(self):
        self.assertEqual(DEFAULT_ALLOWED_HOSTS, [])

    def test_normalize_host_valid(self):
        self.assertEqual(normalize_host("192.168.1.50"), "192.168.1.50")
        self.assertEqual(normalize_host(" 192.168.1.50:80 "), "192.168.1.50:80")
        self.assertEqual(normalize_host("WLED-Tree.local"), "wled-tree.local")
        self.assertEqual(normalize_host("[::1]"), "[::1]")
        self.assertEqual(normalize_host("[fe80::1]:8080"), "[fe80::1]:8080")

    def test_normalize_host_rejects_ssrf(self):
        for bad in (
            "",
            "http://192.168.1.50",
            "192.168.1.50/admin",
            "192.168.1.50?x=1",
            "192.168.1.50#frag",
            "user@192.168.1.50",
            "192.168.1.50:99999",
            "192.168.1.50:0",
            "192.168.1.50:abc",
            "bad host",
            "192.168.1.50\r\nX-Injected: 1",
            "-bad.local",
        ):
            self.assertIsNone(normalize_host(bad), f"Should reject {bad!r}")

    def test_parse_allowed_hosts(self):
        parsed = parse_allowed_hosts(
            "http://192.168.1.50, 192.168.1.51\n192.168.1.50; WLED-Test.local/"
        )
        self.assertEqual(parsed, ["192.168.1.50", "192.168.1.51", "wled-test.local"])

    def test_is_host_allowed(self):
        allowed = ["192.168.1.50", "192.168.1.51"]
        self.assertEqual(is_host_allowed("192.168.1.50", allowed), "192.168.1.50")
        self.assertIsNone(is_host_allowed("192.168.1.1", allowed))
        self.assertIsNone(is_host_allowed("192.168.1.50/json/cfg", allowed))
        self.assertIsNone(is_host_allowed("169.254.169.254", allowed))


class TestFrameParsing(unittest.TestCase):
    def test_parse_v1_and_v2_frames(self):
        raw1 = bytes([0x4C, 0x01, 255, 0, 10, 0, 128, 255])
        f1 = parse_live_frame(raw1)
        self.assertEqual(f1["ver"], 1)
        self.assertEqual(f1["offset"], 2)
        self.assertEqual(base64.b64decode(f1["b64"]), raw1[2:])

        raw2 = bytes([0x4C, 0x02, 0x08, 0x08, 12, 34, 56])
        f2 = parse_live_frame(raw2)
        self.assertEqual(f2["ver"], 2)
        self.assertEqual(f2["offset"], 4)
        self.assertEqual(base64.b64decode(f2["b64"]), bytes([12, 34, 56]))

        self.assertIsNone(parse_live_frame(b""))
        self.assertIsNone(parse_live_frame(b"X\x01\x02\x03\x04"))


class TestExamples(unittest.TestCase):
    def test_xmastree_example_consistent(self):
        ledmap = json.loads((ROOT / "examples/xmastree/ledmap.json").read_text(encoding="utf-8"))
        layout = json.loads((ROOT / "examples/xmastree/layout.json").read_text(encoding="utf-8"))
        self.assertEqual(len(ledmap["map"]), 25)
        self.assertEqual(len(layout["leds"]), 25)
        self.assertEqual(sorted(ledmap["map"]), list(range(25)))
        self.assertEqual(layout["default_ledmap"], ledmap["map"])


class TestHubAndRelay(unittest.IsolatedAsyncioTestCase):
    async def test_allow_list_enforced(self):
        session = _FakeSession()
        hub = WledLiveHub(session, ["192.168.1.50"])

        with self.assertRaises(PermissionError):
            await hub.async_fetch_metadata("192.168.1.99")
        with self.assertRaises(PermissionError):
            await hub.async_set_state("192.168.1.99", {"on": True})
        with self.assertRaises(PermissionError):
            hub.subscribe("192.168.1.50/evil", lambda _: None)

        meta = await hub.async_fetch_metadata("192.168.1.50")
        self.assertEqual(meta["host"], "192.168.1.50")
        self.assertIsNone(meta["ledmap"])
        self.assertEqual(meta["info"]["name"], "DemoWLED")
        await hub.async_shutdown()

    async def test_multiplex_and_pause_when_off(self):
        state_off = _FakeMsg(
            _WS_MSG_TEXT, json.dumps({"state": {"on": False, "bri": 128, "seg": []}})
        )
        black_frame = _FakeMsg(_WS_MSG_BINARY, bytes([0x4C, 0x01, 0, 0, 0, 0, 0, 0]))
        state_on = _FakeMsg(
            _WS_MSG_TEXT, json.dumps({"state": {"on": True, "bri": 128, "seg": []}})
        )
        color_frame = _FakeMsg(_WS_MSG_BINARY, bytes([0x4C, 0x01, 10, 20, 30, 40, 50, 60]))

        session = _FakeSession(ws_messages=[state_off, black_frame, state_on, color_frame])
        relay = WledHostRelay(
            session, "192.168.1.50", max_fps=30, idle_disconnect_seconds=0.05
        )
        ev1: list[dict] = []
        ev2: list[dict] = []
        unsub1 = relay.subscribe(ev1.append)
        unsub2 = relay.subscribe(ev2.append)
        await asyncio.sleep(0.08)

        self.assertEqual(session.ws_connect_count, 1)
        ws = session.ws_instances[0]
        frames = [e for e in ev1 if e["kind"] == "frame"]
        self.assertEqual(len(frames), 1)
        self.assertEqual(base64.b64decode(frames[0]["b64"]), bytes([10, 20, 30, 40, 50, 60]))
        self.assertIn('{"lv":true}', ws.sent)

        relay._handle_text_message(json.dumps({"state": {"on": False, "bri": 128, "seg": []}}))
        await asyncio.sleep(0.02)
        self.assertIn('{"lv":false}', ws.sent)

        unsub1()
        unsub2()
        await asyncio.sleep(0.1)
        self.assertTrue(ws.closed)


if __name__ == "__main__":
    unittest.main()
