"""Authenticated WebSocket API commands for WLED Live Relay."""

from __future__ import annotations

from typing import Any

import voluptuous as vol
from homeassistant.components import websocket_api
from homeassistant.core import HomeAssistant, callback

from .const import DATA_HUB, DOMAIN
from .hub import WledLiveHub


def _get_hub(hass: HomeAssistant) -> WledLiveHub | None:
    domain_data = hass.data.get(DOMAIN)
    if not isinstance(domain_data, dict):
        return None
    hub = domain_data.get(DATA_HUB)
    return hub if isinstance(hub, WledLiveHub) else None


@callback
def async_register_websocket_commands(hass: HomeAssistant) -> None:
    """Register wled_live websocket commands once."""
    websocket_api.async_register_command(hass, ws_list_hosts)
    websocket_api.async_register_command(hass, ws_metadata)
    websocket_api.async_register_command(hass, ws_set_state)
    websocket_api.async_register_command(hass, ws_subscribe)


@websocket_api.websocket_command({vol.Required("type"): "wled_live/list_hosts"})
@callback
def ws_list_hosts(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return the allow-listed WLED hosts."""
    hub = _get_hub(hass)
    if hub is None:
        connection.send_error(msg["id"], "not_configured", "wled_live is not configured")
        return
    connection.send_result(msg["id"], {"hosts": hub.allowed_hosts})


@websocket_api.websocket_command(
    {
        vol.Required("type"): "wled_live/metadata",
        vol.Required("host"): str,
    }
)
@websocket_api.async_response
async def ws_metadata(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Fetch WLED metadata (/ledmap.json, /json/info, /json/state, /presets.json)."""
    hub = _get_hub(hass)
    if hub is None:
        connection.send_error(msg["id"], "not_configured", "wled_live is not configured")
        return
    try:
        data = await hub.async_fetch_metadata(msg["host"])
    except PermissionError as err:
        connection.send_error(msg["id"], "not_allowed", str(err))
        return
    except Exception as err:  # noqa: BLE001
        connection.send_error(msg["id"], "upstream_error", str(err))
        return
    connection.send_result(msg["id"], data)


@websocket_api.websocket_command(
    {
        vol.Required("type"): "wled_live/set_state",
        vol.Required("host"): str,
        vol.Required("state"): dict,
    }
)
@websocket_api.async_response
async def ws_set_state(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Send a JSON state update to an allow-listed WLED controller."""
    hub = _get_hub(hass)
    if hub is None:
        connection.send_error(msg["id"], "not_configured", "wled_live is not configured")
        return
    try:
        data = await hub.async_set_state(msg["host"], msg["state"])
    except PermissionError as err:
        connection.send_error(msg["id"], "not_allowed", str(err))
        return
    except Exception as err:  # noqa: BLE001
        connection.send_error(msg["id"], "upstream_error", str(err))
        return
    connection.send_result(msg["id"], data)


@websocket_api.websocket_command(
    {
        vol.Required("type"): "wled_live/subscribe",
        vol.Required("host"): str,
    }
)
@callback
def ws_subscribe(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Subscribe to relayed live frames and state updates for one WLED host."""
    hub = _get_hub(hass)
    if hub is None:
        connection.send_error(msg["id"], "not_configured", "wled_live is not configured")
        return

    msg_id = msg["id"]

    @callback
    def _forward(event: dict[str, Any]) -> None:
        connection.send_message(websocket_api.event_message(msg_id, event))

    try:
        unsub = hub.subscribe(msg["host"], _forward)
    except PermissionError as err:
        connection.send_error(msg_id, "not_allowed", str(err))
        return

    connection.subscriptions[msg_id] = unsub
    connection.send_result(msg_id)
