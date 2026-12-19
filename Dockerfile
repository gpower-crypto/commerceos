# Local build only; no cloud resources or deployment.
FROM node:24.24.0-bookworm-slim AS build
WORKDIR /app
ENV CI=true
RUN npm install --global pnpm@10.24.0
COPY . .
RUN pnpm install --frozen-lockfile && node scripts/local-build.mjs
# Test-only executables must not be present in the production-intended image.
RUN rm -f .runtime/apps/api/src/review-local.js* .runtime/apps/worker/src/test-provider.js* .runtime/apps/worker/src/sandbox-verify.js*
FROM node:24.24.0-bookworm-slim
WORKDIR /app
ARG COMMIT_SHA=local
ENV NODE_ENV=production COMMERCEOS_COMMIT=$COMMIT_SHA HOST=0.0.0.0 PORT=8080
LABEL org.opencontainers.image.revision=$COMMIT_SHA
COPY --from=build --chown=node:node /app/package.json /app/package.json
COPY --from=build --chown=node:node /app/node_modules /app/node_modules
COPY --from=build --chown=node:node /app/packages /app/packages
COPY --from=build --chown=node:node /app/apps /app/apps
COPY --from=build --chown=node:node /app/.runtime /app/.runtime
RUN rm -f /app/apps/api/src/review-local.ts /app/apps/worker/src/test-provider.ts /app/apps/worker/src/sandbox-verify.ts
USER node
EXPOSE 8080
ENTRYPOINT ["node",".runtime/apps/api/src/server.js"]
