FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    openssh-client \
    ca-certificates \
    curl \
  && rm -rf /var/lib/apt/lists/*

# Run as an unprivileged user: a token holder gets a shell as this user, not
# root in the container. UID/GID 10001 own /data (chown ./data on upgrade).
RUN groupadd --system --gid 10001 virelia \
  && useradd --system --uid 10001 --gid virelia --create-home --home-dir /home/virelia --shell /bin/bash virelia \
  && mkdir -p /data/workspace \
  && chown -R virelia:virelia /data

WORKDIR /app
COPY --chown=root:root . /app

ENV NODE_ENV=production \
    DOCKER_CONTAINER=1 \
    HOME=/home/virelia \
    WEBAPP_HOST=0.0.0.0 \
    WEBAPP_PORT=8788 \
    AGENT_HUB_DIR=/data \
    AGENT_HUB_CWD=/data/workspace

USER virelia
VOLUME ["/data"]
EXPOSE 8788

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8788/healthz || exit 1

CMD ["node", "telegram-bot.mjs"]
