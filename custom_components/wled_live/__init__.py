"""WLED Live Relay integration for Home Assistant."""

from __future__ import annotations

import logging
from pathlib import Path

from homeassistant.components.frontend import add_extra_js_url
from homeassistant.components.http import StaticPathConfig
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import EVENT_HOMEASSISTANT_STOP
from homeassistant.core import Event, HomeAssistant
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.typing import ConfigType

from .const import (
    CONF_ALLOWED_HOSTS,
    CONF_MAX_FPS,
    DATA_FRONTEND_REGISTERED,
    DATA_HUB,
    DATA_WS_REGISTERED,
    DEFAULT_ALLOWED_HOSTS,
    DEFAULT_MAX_FPS,
    DOMAIN,
    FRONTEND_URL_PATH,
    VERSION,
)
from .hub import WledLiveHub
from .websocket_api import async_register_websocket_commands

_LOGGER = logging.getLogger(__name__)


async def _async_register_frontend(hass: HomeAssistant) -> None:
    """Expose the bundled Lovelace card JS and auto-register it with HA frontend."""
    domain_data = hass.data.setdefault(DOMAIN, {})
    if domain_data.get(DATA_FRONTEND_REGISTERED):
        return

    card_path = Path(__file__).parent / "frontend" / "wled-live-card.js"
    if not card_path.is_file():
        _LOGGER.warning("Bundled frontend card not found at %s", card_path)
        return

    await hass.http.async_register_static_paths(
        [StaticPathConfig(FRONTEND_URL_PATH, str(card_path), cache_headers=False)]
    )
    add_extra_js_url(hass, f"{FRONTEND_URL_PATH}?v={VERSION}")
    domain_data[DATA_FRONTEND_REGISTERED] = True


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    """Set up domain storage, frontend asset, and websocket commands once."""
    domain_data = hass.data.setdefault(DOMAIN, {})
    if not domain_data.get(DATA_WS_REGISTERED):
        async_register_websocket_commands(hass)
        domain_data[DATA_WS_REGISTERED] = True
    await _async_register_frontend(hass)
    return True


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Set up WLED Live Relay from a config entry."""
    domain_data = hass.data.setdefault(DOMAIN, {})
    if not domain_data.get(DATA_WS_REGISTERED):
        async_register_websocket_commands(hass)
        domain_data[DATA_WS_REGISTERED] = True
    await _async_register_frontend(hass)

    hosts = entry.options.get(
        CONF_ALLOWED_HOSTS,
        entry.data.get(CONF_ALLOWED_HOSTS, DEFAULT_ALLOWED_HOSTS),
    )
    max_fps = entry.options.get(
        CONF_MAX_FPS,
        entry.data.get(CONF_MAX_FPS, DEFAULT_MAX_FPS),
    )

    session = async_get_clientsession(hass)
    hub = WledLiveHub(session=session, allowed_hosts=hosts, max_fps=max_fps)
    domain_data[DATA_HUB] = hub

    async def _async_on_stop(_event: Event) -> None:
        await hub.async_shutdown()

    entry.async_on_unload(
        hass.bus.async_listen_once(EVENT_HOMEASSISTANT_STOP, _async_on_stop)
    )
    entry.async_on_unload(entry.add_update_listener(async_update_options))
    return True


async def async_update_options(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Apply updated allow-list and FPS cap without restarting Home Assistant."""
    domain_data = hass.data.get(DOMAIN, {})
    hub: WledLiveHub | None = domain_data.get(DATA_HUB)
    if hub is None:
        return
    hosts = entry.options.get(
        CONF_ALLOWED_HOSTS,
        entry.data.get(CONF_ALLOWED_HOSTS, DEFAULT_ALLOWED_HOSTS),
    )
    max_fps = entry.options.get(
        CONF_MAX_FPS,
        entry.data.get(CONF_MAX_FPS, DEFAULT_MAX_FPS),
    )
    await hub.async_update_config(allowed_hosts=hosts, max_fps=max_fps)


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Unload config entry and close all active WLED relays."""
    domain_data = hass.data.get(DOMAIN, {})
    hub: WledLiveHub | None = domain_data.pop(DATA_HUB, None)
    if hub is not None:
        await hub.async_shutdown()
    return True
