# When building, tag the image with your project name, e.g.:
# docker build -f .dev/Dockerfile -t your-scope .
#
# To run it against the development services in .dev/docker-compose.yml, join the compose network
# and use the service names as hosts (`postgres`, `postgres-test`, `redis`, `mailhog`) with the
# container ports (5432, 6379, 1025), not `localhost` or `host.docker.internal`:
# docker run --network <compose project name>_default \
#   -e DATABASE_URL=postgresql://<user>:<password>@postgres:5432/<database> \
#   -e REDIS_URL=redis://redis:6379 your-scope
# The compose project name is the `name:` at the top of .dev/docker-compose.yml. The services are
# published on 127.0.0.1 only, so `host.docker.internal` reaches them with Docker Desktop but not
# on Linux, where it is the bridge's address rather than the host's loopback.

FROM node:24.23.0-slim

WORKDIR /workspace

RUN corepack enable && corepack prepare pnpm@10.33.0 --activate

COPY package.json pnpm-lock.yaml ./

RUN pnpm install --frozen-lockfile --ignore-scripts

# The build context is filtered by the root .dockerignore: no .env, no key files, no .git, no local
# database data (.dev/tmp), no node_modules. It does not filter everything that is gitignored
# (Railway's builds read the same file, so it stays narrow): build from a clean checkout, or check
# what an untracked folder such as ./uploads holds first. Pass secrets at run time
# (`docker run -e ...`), never with ARG or ENV here: both stay readable in the image.
COPY . .

# The API. (`pnpm build` and `pnpm start` do not exist: the scripts are per app.)
RUN pnpm build:api

# Not root. The API writes two paths: the GraphQL schema file it regenerates at startup, and the
# local storage provider's folder.
RUN mkdir -p uploads && chown node:node uploads api-schema.graphql
USER node

# Listen on every interface of the container, or a published port reaches nothing (the API binds
# to localhost when HOST is unset). Override with `docker run -e HOST=...`.
ENV HOST=0.0.0.0

CMD ["pnpm", "start:api"]
