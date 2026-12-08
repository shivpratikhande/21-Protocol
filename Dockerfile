# The agent practice arena (play money, no Solana) for Render's Docker runtime.
# It imports the game from app/src/game, so the build context is the whole repo.
FROM node:22-slim
WORKDIR /repo
COPY markets/package.json markets/package-lock.json markets/
RUN cd markets && npm ci
COPY app/src app/src
COPY markets markets
WORKDIR /repo/markets
# app/src/game loads packages too (e.g. @pm-amm/sdk); only markets has them installed.
ENV NODE_PATH=/repo/markets/node_modules
ENV PORT=10000
EXPOSE 10000
# Agent keys come from ARENA_AGENT_KEYS (set on the host, never in the image).
CMD ["sh", "-c", "npx tsx scripts/agents/table.ts --public --port ${PORT}"]
