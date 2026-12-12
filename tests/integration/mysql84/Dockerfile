# CI fixture only. No app image, project .env files, database or production build.
FROM node:22-bookworm AS deps
WORKDIR /fixture
COPY package.json package-lock.json ./
COPY vendor/braces ./vendor/braces
RUN PRISMA_CLI_BINARY_TARGETS=debian-openssl-3.0.x,rhel-openssl-3.0.x npm ci --no-audit --no-fund \
    && test -x node_modules/@prisma/engines/schema-engine-rhel-openssl-3.0.x
COPY prisma.config.ts ./
COPY prisma/schema.prisma ./prisma/schema.prisma
# generate reads the schema/config only. This unusable URL never reaches runtime.
RUN DATABASE_URL=mysql://unused.invalid/unused ./node_modules/.bin/prisma generate

FROM oven/bun:1.3.6 AS runtime
FROM mysql:8.4.7
WORKDIR /fixture
COPY --from=deps /usr/local/bin/node /usr/local/bin/node
COPY --from=runtime /usr/local/bin/bun /usr/local/bin/bun
COPY --from=deps /fixture/node_modules ./node_modules
# Preserve npm's local file dependency target (node_modules/braces can be a symlink).
COPY --from=deps /fixture/vendor ./vendor
COPY --from=deps /fixture/lib/generated ./lib/generated
COPY prisma ./prisma
COPY service ./service
COPY scripts ./scripts
COPY tests/integration ./tests/integration
USER mysql
# Check native runtime/loader dependencies on Oracle Linux while building; no DB.
RUN /usr/local/bin/node --version && /usr/local/bin/bun --version \
    && /fixture/node_modules/@prisma/engines/schema-engine-rhel-openssl-3.0.x --version \
    && /usr/local/bin/node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON \
       --experimental-transform-types --import ./scripts/retention-pilot-typescript.mjs tests/integration/mysql84/seal-policy-ci.mjs --offline-policy \
    && /usr/local/bin/bun --no-env-file -e "import { exerciseLargeExecutor } from './tests/integration/large-executor-mysql84.ts'; import { exerciseLargePilot } from './tests/integration/large-pilot-mysql84.ts'; import { runSealCLI } from './scripts/retention-pilot-seal.ts'; import { runClaimedPilot } from './scripts/retention-large-pilot-worker.ts'; if ([exerciseLargeExecutor,exerciseLargePilot,runSealCLI,runClaimedPilot].some(fn => typeof fn !== 'function')) throw Error('fixture import failed')"
ENTRYPOINT ["/usr/local/bin/bun"]
