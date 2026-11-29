FROM node:24-bookworm-slim
ARG CODEX_VERSION=0.170.0
ARG CLAUDE_VERSION=2.1.319
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/* \
    && npm install -g @openai/codex@${CODEX_VERSION} @anthropic-ai/claude-code@${CLAUDE_VERSION} \
    && npm cache clean --force
COPY bridge.mjs /opt/fastharness/bridge.mjs
ENV HOME=/home/runner TMPDIR=/tmp PATH=/usr/local/bin:/usr/bin:/bin
ENTRYPOINT ["node", "/opt/fastharness/bridge.mjs"]
