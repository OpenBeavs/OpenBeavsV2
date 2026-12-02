"""FastAPI entrypoint. Mounts routers only; contains no feature logic."""

import logging
import re
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from application_services.auth.config import check_auth_config
from application_services.auth.router import router as auth_router
from application_services.chat.router import router as chat_router

_QUERY_IN_LOG_RE = re.compile(r"\?[^\s\"]*")


class _StripAccessLogQueryFilter(logging.Filter):
    """Strip query strings from Uvicorn access records so OAuth parameters are never logged."""

    def filter(self, record: logging.LogRecord) -> bool:
        args = record.args
        if isinstance(args, tuple) and len(args) == 5 and isinstance(args[2], str):
            path, sep, _ = args[2].partition("?")
            if sep:
                record.args = (*args[:2], path, *args[3:])
        elif isinstance(record.msg, str) and "?" in record.msg and not args:
            record.msg = _QUERY_IN_LOG_RE.sub("", record.msg)
        return True


def _install_access_log_filter() -> None:
    """Attach the query-stripping filter to ``uvicorn.access`` without duplicating it."""
    access_logger = logging.getLogger("uvicorn.access")
    if not any(isinstance(f, _StripAccessLogQueryFilter) for f in access_logger.filters):
        access_logger.addFilter(_StripAccessLogQueryFilter())


_install_access_log_filter()


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    """Configure logging and refuse unsafe dev auth settings in deployments."""
    logging.basicConfig(level=logging.WARNING)
    logging.getLogger("application_services").setLevel(logging.INFO)
    _install_access_log_filter()
    check_auth_config()
    yield


app = FastAPI(title="OpenBeavs v2 (prototype)", lifespan=lifespan)

# Allow cross-origin requests from SvelteKit frontend (dev & OSU production domains)
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"https?://(localhost|127\.0\.0\.1)(:[0-9]+)?|https://.*\.oregonstate\.edu",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health", tags=["health"])
def health_check() -> dict[str, str]:
    """Health check endpoint for Cloud Run readiness and local dev."""
    return {"status": "ok", "app": "OpenBeavs v2"}


# Mount domain routers
app.include_router(auth_router, prefix="/auth", tags=["auth"])
app.include_router(chat_router, prefix="/chat", tags=["chat"])

# Compatibility alias for Azure Entra ID registered callback path (/oauth/microsoft/callback)
from application_services.auth.router import oauth_callback

app.add_api_route(
    "/oauth/microsoft/callback",
    oauth_callback,
    methods=["GET"],
    include_in_schema=False,
)
