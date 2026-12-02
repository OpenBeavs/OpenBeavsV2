"""Regression checks for container NGINX and Uvicorn access logging configuration."""

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
NGINX_TEMPLATE = ROOT / "chat-system" / "nginx.conf.template"
ENTRYPOINT = ROOT / "chat-system" / "entrypoint.sh"


def test_nginx_access_log_uses_sanitized_format_without_query_or_referer() -> None:
    """NGINX container logs must omit query strings and Referer headers."""
    conf = NGINX_TEMPLATE.read_text(encoding="utf-8")

    # Must define a named custom log format and bind access_log to it.
    format_match = re.search(
        r"log_format\s+(\w+)\s+([^;]+);", conf, flags=re.DOTALL
    )
    assert format_match is not None, "Expected a custom log_format in nginx.conf.template"
    format_name, format_body = format_match.group(1), format_match.group(2)

    assert re.search(rf"access_log\s+/dev/stdout\s+{re.escape(format_name)}\s*;", conf)
    vars_in_format = set(re.findall(r"\$([A-Za-z_][A-Za-z0-9_]*)", format_body))
    assert "uri" in vars_in_format
    assert vars_in_format.isdisjoint(
        {"request", "request_uri", "args", "query_string", "http_referer"}
    )


def test_chat_system_entrypoint_disables_uvicorn_access_log() -> None:
    """Uvicorn runs behind NGINX in the container and must not emit unsanitized access logs."""
    script = ENTRYPOINT.read_text(encoding="utf-8")
    assert "--no-access-log" in script
