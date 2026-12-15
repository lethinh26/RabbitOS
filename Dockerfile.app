FROM node:26.15.0-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f AS build
WORKDIR /app
RUN npm install -g pnpm@11.24.0
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build && CI=true pnpm install --prod --frozen-lockfile
FROM node:26.15.0-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f
WORKDIR /app
ENV NODE_ENV=production APP_ENV=production RABBIT_MIGRATIONS_DIR=/app/packages/database/migrations
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/packages/database/migrations ./packages/database/migrations
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build /app/package.json ./package.json
USER node
EXPOSE 3000
CMD ["node","dist/apps/api/src/index.js"]
