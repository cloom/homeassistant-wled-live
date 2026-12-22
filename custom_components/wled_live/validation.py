"""Strict host validation and allow-list helpers (SSRF protection)."""

from __future__ import annotations

import ipaddress
import re
from collections.abc import Iterable

# RFC-1123 hostname (labels 1..63 chars, total <= 253)
_HOSTNAME_RE = re.compile(
    r"^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)"
    r"(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*$"
)
_FORBIDDEN_CHARS = set("/?#@\\ \t\r\n")


def normalize_host(raw: str) -> str | None:
    """Validate and normalize a host (IPv4, bracketed IPv6, or RFC-1123 hostname) with optional port.

    Returns None for anything containing paths, queries, userinfo, whitespace, or schemes.
    """
    if not isinstance(raw, str):
        return None
    value = raw.strip()
    if not value:
        return None
    if any(ch in _FORBIDDEN_CHARS or ord(ch) < 32 or ord(ch) == 127 for ch in value):
        return None
    if "://" in value:
        return None

    host_part: str
    port_part: int | None = None

    if value.startswith("["):
        # Bracketed IPv6: [::1] or [::1]:8080
        close = value.find("]")
        if close <= 1:
            return None
        ipv6_str = value[1:close]
        rest = value[close + 1 :]
        try:
            ip = ipaddress.IPv6Address(ipv6_str)
        except ValueError:
            return None
        if rest:
            if not rest.startswith(":"):
                return None
            port_str = rest[1:]
            if not port_str.isdigit():
                return None
            port_part = int(port_str)
            if not (1 <= port_part <= 65535):
                return None
        host_part = f"[{ip.compressed}]"
    else:
        # Plain IPv4, plain IPv6 without port, or hostname[:port]
        if value.count(":") > 1:
            # Bare IPv6 address
            try:
                ip = ipaddress.IPv6Address(value)
            except ValueError:
                return None
            return f"[{ip.compressed}]"
        if ":" in value:
            host_candidate, port_str = value.rsplit(":", 1)
            if not port_str.isdigit():
                return None
            port_part = int(port_str)
            if not (1 <= port_part <= 65535):
                return None
        else:
            host_candidate = value

        # Check IPv4 first
        try:
            ip4 = ipaddress.IPv4Address(host_candidate)
            host_part = str(ip4)
        except ValueError:
            if not _HOSTNAME_RE.match(host_candidate):
                return None
            host_part = host_candidate.lower()

    if port_part is not None:
        return f"{host_part}:{port_part}"
    return host_part


def parse_allowed_hosts(raw: str | Iterable[str]) -> list[str]:
    """Parse comma/newline-separated allowed hosts, stripping optional http(s)/ws(s) prefixes."""
    if isinstance(raw, str):
        tokens = re.split(r"[\s,;]+", raw)
    else:
        tokens = []
        for item in raw:
            if isinstance(item, str):
                tokens.extend(re.split(r"[\s,;]+", item))

    result: list[str] = []
    seen: set[str] = set()
    for token in tokens:
        cleaned = token.strip()
        if not cleaned:
            continue
        lower = cleaned.lower()
        for prefix in ("http://", "https://", "ws://", "wss://"):
            if lower.startswith(prefix):
                cleaned = cleaned[len(prefix) :]
                break
        cleaned = cleaned.rstrip("/")
        normalized = normalize_host(cleaned)
        if normalized is None:
            raise ValueError(f"Invalid host: {token!r}")
        if normalized not in seen:
            seen.add(normalized)
            result.append(normalized)
    return result


def is_host_allowed(host: str, allowed_hosts: Iterable[str]) -> str | None:
    """Return normalized host iff it strictly matches an entry in allowed_hosts."""
    normalized = normalize_host(host)
    if normalized is None:
        return None
    allowed_set = {
        norm for entry in allowed_hosts if (norm := normalize_host(entry)) is not None
    }
    return normalized if normalized in allowed_set else None
