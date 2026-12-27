# syntax=docker/dockerfile:1

FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
# Linux ignores a signal sent to process 1 unless the program handles it. Node only does so once `serve` is up, and Nest
# ends the process by sending it the signal again. Behind tini, Node is an ordinary process.
RUN apt-get update \
  && apt-get install --yes --no-install-recommends tini \
  && rm -rf /var/lib/apt/lists/* \
  && install --directory --owner=node --group=node /data /work

COPY --from=build /app/node_modules /app/node_modules
COPY --from=build /app/dist /app/dist
COPY package.json LICENSE /app/
COPY docs/iam-policy.json /app/docs/
COPY data /app/data
COPY examples /app/examples

# A published port cannot reach a server on the container's own loopback. Who can connect is decided by `docker run -p`:
# without TERRATRIM_API_TOKEN there is no login, so publish on 127.0.0.1.
ENV NODE_ENV=production \
  TERRATRIM_HOST=0.0.0.0 \
  TERRATRIM_PORT=3000 \
  TERRATRIM_DATABASE=/data/terratrim.db

# The node user, as a number so that Kubernetes can check runAsNonRoot.
USER 1000:1000
VOLUME /data
# terratrim.json and relative paths are looked up here.
WORKDIR /work
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=2s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.TERRATRIM_PORT}/healthz`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

ENTRYPOINT ["tini", "--", "node", "/app/dist/main.js"]
CMD ["serve"]
