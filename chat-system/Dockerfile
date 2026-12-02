FROM node:22-slim AS web-ui-build

WORKDIR /build

COPY web-ui/package.json web-ui/package-lock.json ./
RUN npm ci

COPY web-ui/ ./
RUN npm run build

FROM python:3.12-slim

COPY --from=ghcr.io/astral-sh/uv:0.13.9 /uv /usr/local/bin/uv

RUN apt-get update && apt-get install -y --no-install-recommends nginx \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH="/app/.venv/bin:$PATH"

COPY application-services/pyproject.toml application-services/uv.lock ./
RUN uv sync --locked --no-dev --no-install-project

COPY application-services/application_services ./application_services
COPY application-services/migrations ./migrations
COPY application-services/alembic.ini ./alembic.ini
RUN uv sync --locked --no-dev --no-editable

COPY --from=web-ui-build /build/build /usr/share/nginx/html
COPY nginx.conf.template /etc/nginx/openbeavs.conf.template
COPY entrypoint.sh /app/entrypoint.sh

RUN sed -i 's/\r$//' /app/entrypoint.sh \
    && chmod +x /app/entrypoint.sh \
    && useradd --create-home --shell /bin/sh app \
    && chown -R app:app /var/log/nginx /var/lib/nginx

USER app

EXPOSE 8080

CMD ["/app/entrypoint.sh"]
