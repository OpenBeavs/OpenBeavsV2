FROM python:3.12-slim

COPY --from=ghcr.io/astral-sh/uv:0.10.0 /uv /usr/local/bin/uv
WORKDIR /app

COPY pyproject.toml uv.lock ./
COPY conversation_agent ./conversation_agent
RUN uv sync --locked --no-dev --no-editable

CMD ["/bin/sh", "-c", "exec /app/.venv/bin/uvicorn conversation_agent.run:create_app --factory --host 0.0.0.0 --port \"${PORT:-8080}\""]
