# syntax=docker/dockerfile:1
# One image build, two runtime targets: `api` (:5050) and `mcp-meta` (:9876, with the agent pods).
# Node 24: mcp-meta keeps its registry in node:sqlite (Node 22.13+).

FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY . .
RUN npm ci && npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends curl tini ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY --from=build --chown=node:node /app /app
ENTRYPOINT ["/usr/bin/tini", "--"]

FROM runtime AS api
USER node
EXPOSE 5050
HEALTHCHECK --interval=15s --timeout=5s --retries=5 CMD curl -fsS http://127.0.0.1:5050/healthz || exit 1
CMD ["node", "apps/api/dist/main.js"]

FROM runtime AS mcp-meta
ENV MCP_META_PODS_DIR=/app/pods \
    MCP_META_DATA_DIR=/data/mcp-meta
RUN mkdir -p /data/mcp-meta && chown -R node:node /data
USER node
EXPOSE 9876
HEALTHCHECK --interval=15s --timeout=5s --retries=5 CMD curl -fsS http://127.0.0.1:9876/health || exit 1
CMD ["node", "apps/mcp-meta/dist/main.js", "--manifests", "apps/mcp-meta/manifests", "--transport", "api", "--host", "0.0.0.0", "--port", "9876"]
