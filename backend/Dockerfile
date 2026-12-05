# Build context is the repository root (so the sample PDFs can be included).
FROM node:22-bookworm-slim AS deps
WORKDIR /app/backend
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM deps AS build
COPY backend/ ./
RUN npm run build

# One image for the API, the worker, the CLI and the tests. It keeps the dev
# dependencies so tests can run inside Compose; a production build would add
# an `npm prune --omit=dev` stage.
FROM node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app/backend
COPY --from=deps /app/backend/node_modules ./node_modules
COPY --from=build /app/backend/dist ./dist
COPY backend/package.json backend/tsconfig.json backend/vitest.config.ts ./
COPY backend/src ./src
COPY backend/test ./test
COPY samples /app/samples
ENV SAMPLES_DIR=/app/samples
# The test runner writes a compiled config and a cache next to the sources.
RUN mkdir -p node_modules/.vite node_modules/.vite-temp \
 && chown node:node . node_modules node_modules/.vite node_modules/.vite-temp
USER node
EXPOSE 3000
CMD ["node", "dist/server.js"]
