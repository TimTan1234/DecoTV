# EXPERIMENTAL PoC adapter (DecoTV /v1 -> isolated Meow apiserver).
# Not production ready; see README.md in this directory.
#
# Pin the base image by digest when building for anything beyond a local
# experiment, e.g. --build-arg NODE_IMAGE=node:22-alpine@sha256:<digest>.
ARG NODE_IMAGE=node:22-alpine
FROM ${NODE_IMAGE}

WORKDIR /app
# Only the adapter script. No JAR, plugin, subscription, token or media data
# is ever copied into this image.
COPY server.mjs ./server.mjs

ENV NODE_ENV=production
USER 65532:65532
EXPOSE 8080

# The adapter refuses to start without BRIDGE_TOKEN, BRIDGE_CONFIG_ID,
# BRIDGE_PLUGIN_SHA256 and a readable BRIDGE_PLUGIN_PATH whose actual SHA-256
# matches BRIDGE_PLUGIN_SHA256 (see README.md).
CMD ["node", "server.mjs"]
