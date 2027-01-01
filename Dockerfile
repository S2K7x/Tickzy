# syntax=docker/dockerfile:1
# One image for every process (ADR-065): web (API, webhooks, web app), worker, and the release step (config check + migrations).
# The server runs TypeScript directly on Node (type stripping), so there is no server build; only the web app is built.
# Written out, not an ARG, so that Dependabot can update it.
FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS platform

FROM platform AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
WORKDIR /app
RUN npm install --global pnpm@10.28.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/db/package.json packages/db/
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY apps/widget/package.json apps/widget/

FROM base AS web
RUN pnpm install --frozen-lockfile --filter "@tickzy/web..." --ignore-scripts
COPY packages/shared packages/shared
COPY apps/web apps/web
RUN pnpm --filter @tickzy/web build

FROM base AS deps
RUN pnpm install --frozen-lockfile --prod --filter "@tickzy/server..." --ignore-scripts

FROM platform AS runtime
WORKDIR /app
COPY --from=deps /app/node_modules node_modules
COPY --from=deps /app/apps/server/node_modules apps/server/node_modules
COPY --from=deps /app/packages/db/node_modules packages/db/node_modules
COPY --from=deps /app/packages/shared/node_modules packages/shared/node_modules
COPY package.json pnpm-workspace.yaml ./
COPY packages packages
COPY apps/server apps/server
COPY apps/widget/src apps/widget/src
COPY --from=web /app/apps/web/dist web
COPY deploy/entrypoint.sh /usr/local/bin/tickzy
# npm and yarn are not needed to run, and bring their own dependencies to keep patched.
RUN chmod 0755 /usr/local/bin/tickzy && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg
ARG RELEASE=dev
ENV NODE_ENV=production PORT=8080 WEB_DIR=/app/web RELEASE=${RELEASE}
USER node
EXPOSE 8080
ENTRYPOINT ["tickzy"]
CMD ["web"]
