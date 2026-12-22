"""Constants for the WLED Live Relay integration."""

from __future__ import annotations

DOMAIN = "wled_live"
VERSION = "1.0.0"

CONF_ALLOWED_HOSTS = "allowed_hosts"
CONF_MAX_FPS = "max_fps"

DEFAULT_ALLOWED_HOSTS: list[str] = []
DEFAULT_MAX_FPS = 22
MIN_FPS = 5
MAX_FPS = 45

IDLE_DISCONNECT_SECONDS = 3.0
HTTP_TIMEOUT_SECONDS = 5.0
WS_HEARTBEAT_SECONDS = 15.0
WS_RECEIVE_TIMEOUT_SECONDS = 15.0

DATA_HUB = "hub"
DATA_WS_REGISTERED = "ws_registered"
DATA_FRONTEND_REGISTERED = "frontend_registered"

FRONTEND_URL_PATH = "/wled_live/wled-live-card.js"
