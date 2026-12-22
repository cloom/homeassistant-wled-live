"""Config flow and options flow for WLED Live Relay."""

from __future__ import annotations

from typing import Any

import voluptuous as vol
from homeassistant import config_entries
from homeassistant.core import callback

from .const import (
    CONF_ALLOWED_HOSTS,
    CONF_MAX_FPS,
    DEFAULT_ALLOWED_HOSTS,
    DEFAULT_MAX_FPS,
    DOMAIN,
    MAX_FPS,
    MIN_FPS,
)
from .validation import parse_allowed_hosts


def _hosts_to_text(hosts: list[str] | str) -> str:
    if isinstance(hosts, list):
        return "\n".join(hosts)
    return str(hosts or "")


def _build_schema(hosts_default: str, fps_default: int) -> vol.Schema:
    return vol.Schema(
        {
            vol.Required(CONF_ALLOWED_HOSTS, default=hosts_default): str,
            vol.Required(CONF_MAX_FPS, default=fps_default): vol.All(
                vol.Coerce(int), vol.Range(min=MIN_FPS, max=MAX_FPS)
            ),
        }
    )


class WledLiveConfigFlow(config_entries.ConfigFlow, domain=DOMAIN):
    """Handle a single config entry for WLED Live Relay."""

    VERSION = 1

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> config_entries.ConfigFlowResult:
        """Initial setup step."""
        await self.async_set_unique_id(DOMAIN)
        self._abort_if_unique_id_configured()

        errors: dict[str, str] = {}
        default_text = _hosts_to_text(DEFAULT_ALLOWED_HOSTS)
        default_fps = DEFAULT_MAX_FPS

        if user_input is not None:
            raw_hosts = user_input.get(CONF_ALLOWED_HOSTS, "")
            default_text = str(raw_hosts)
            default_fps = int(user_input.get(CONF_MAX_FPS, DEFAULT_MAX_FPS))
            try:
                hosts = parse_allowed_hosts(raw_hosts)
            except ValueError:
                hosts = []
            if not hosts:
                errors[CONF_ALLOWED_HOSTS] = "invalid_hosts"
            else:
                return self.async_create_entry(
                    title="WLED Live Relay",
                    data={
                        CONF_ALLOWED_HOSTS: hosts,
                        CONF_MAX_FPS: default_fps,
                    },
                )

        return self.async_show_form(
            step_id="user",
            data_schema=_build_schema(default_text, default_fps),
            errors=errors,
        )

    @staticmethod
    @callback
    def async_get_options_flow(
        config_entry: config_entries.ConfigEntry,
    ) -> WledLiveOptionsFlow:
        """Return options flow."""
        return WledLiveOptionsFlow()


class WledLiveOptionsFlow(config_entries.OptionsFlow):
    """Allow updating allow-listed WLED hosts and max FPS without restarting HA."""

    async def async_step_init(
        self, user_input: dict[str, Any] | None = None
    ) -> config_entries.ConfigFlowResult:
        """Edit allowed hosts and max FPS."""
        errors: dict[str, str] = {}
        current_hosts = self.config_entry.options.get(
            CONF_ALLOWED_HOSTS,
            self.config_entry.data.get(CONF_ALLOWED_HOSTS, DEFAULT_ALLOWED_HOSTS),
        )
        current_fps = int(
            self.config_entry.options.get(
                CONF_MAX_FPS,
                self.config_entry.data.get(CONF_MAX_FPS, DEFAULT_MAX_FPS),
            )
        )
        default_text = _hosts_to_text(current_hosts)

        if user_input is not None:
            raw_hosts = user_input.get(CONF_ALLOWED_HOSTS, "")
            default_text = str(raw_hosts)
            current_fps = int(user_input.get(CONF_MAX_FPS, DEFAULT_MAX_FPS))
            try:
                hosts = parse_allowed_hosts(raw_hosts)
            except ValueError:
                hosts = []
            if not hosts:
                errors[CONF_ALLOWED_HOSTS] = "invalid_hosts"
            else:
                return self.async_create_entry(
                    title="",
                    data={
                        CONF_ALLOWED_HOSTS: hosts,
                        CONF_MAX_FPS: current_fps,
                    },
                )

        return self.async_show_form(
            step_id="init",
            data_schema=_build_schema(default_text, current_fps),
            errors=errors,
        )
