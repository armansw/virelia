FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    openssh-client \
    ca-certificates \
    curl \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY . /app

ENV NODE_ENV=production \
    DOCKER_CONTAINER=1 \
    WEBAPP_HOST=0.0.0.0 \
    WEBAPP_PORT=8788 \
    AGENT_HUB_DIR=/data

VOLUME ["/data"]
EXPOSE 8788

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8788/healthz || exit 1

CMD ["node", "telegram-bot.mjs"]
