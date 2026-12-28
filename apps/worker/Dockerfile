# Eyadex worker (NestJS on Fastify, the outbox dispatcher) — production image. Build from the repository root:
#   docker build -f apps/worker/Dockerfile .
# Same store-first layering as apps/api/Dockerfile: `pnpm fetch` reads pnpm-lock.yaml alone, so a new
# workspace package never needs another COPY line here. The runtime stage receives a `pnpm deploy` bundle:
# apps/worker's production dependencies (nodemailer included) plus the built workspace packages it imports —
# no sources, no devDependencies, no other app.
# The invoice PDF toolchain is the API's own recipe (apps/api/assets/invoice-pdf/build-native.sh) and the
# asset files are copied from the same repository paths, so nothing is duplicated in the repository. The
# deploy bundle carries no assets — apps/worker's `files` is ["dist"] — so the runtime stage copies them.
# Stop grace period: the orchestrator's must exceed the shutdown watchdog (apps/worker/src/shared/
# worker-shutdown.ts): 45000 ms with invoice PDFs disabled (e.g. a 60 s grace, ADR-0015), and 90000 ms
# with them enabled, which needs an externally verified stop grace above 90 s before activation (ADR-0043).

# Native ABI matches the runtime base; build-native.sh pins and checksums the sources it downloads.
FROM node:24-alpine@sha256:44fce696f38ba8c987c4db89954051000bbd05ffd8d8659ba15ed4a8602e937f AS pdf-tools
ARG TARGETARCH
RUN test "$TARGETARCH" = amd64 || { echo "invoice_pdf_unsupported_architecture" >&2; exit 1; }
RUN apk add --no-cache g++ cmake ninja pkgconf openssl-dev zlib-dev jpeg-dev curl
WORKDIR /src
COPY apps/api/assets/invoice-pdf/build-native.sh apps/api/assets/invoice-pdf/qpdf-memory.cc apps/api/assets/invoice-pdf/pdf-limit-launcher.cc ./
RUN sh build-native.sh

# ---- build ----
FROM node:24-alpine@sha256:44fce696f38ba8c987c4db89954051000bbd05ffd8d8659ba15ed4a8602e937f AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@12.5.1 --activate
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
RUN pnpm fetch
COPY . .
RUN pnpm install --offline --frozen-lockfile
# apps/worker and every workspace package it depends on (they are consumed from dist/).
RUN pnpm --filter "@eyadex/worker..." build
# A self-contained copy of apps/worker with its production dependencies; workspace packages are copied in
# (injected), not symlinked to sources that the runtime stage does not have.
RUN pnpm --filter @eyadex/worker deploy --prod --config.inject-workspace-packages=true /out

# ---- runtime ----
FROM node:24-alpine@sha256:44fce696f38ba8c987c4db89954051000bbd05ffd8d8659ba15ed4a8602e937f AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    WORKER_HOST=0.0.0.0 \
    WORKER_PORT=3002
RUN apk add --no-cache libstdc++ libcrypto3 zlib libjpeg-turbo tini \
    && addgroup -S eyadex && adduser -S eyadex -G eyadex \
    && mkdir /pdf-root && chmod 555 /pdf-root
COPY --from=build --chown=eyadex:eyadex /out ./
COPY --chown=eyadex:eyadex apps/api/assets/invoice-pdf/*.mjs ./assets/invoice-pdf/
COPY --chown=eyadex:eyadex apps/api/assets/fonts ./assets/fonts
COPY --from=pdf-tools /usr/local/bin/typst /usr/local/bin/qpdf /usr/local/bin/qpdf-memory /usr/local/bin/pdf-limit-launcher /usr/local/bin/
COPY --from=pdf-tools /usr/local/lib/libqpdf.so* /usr/local/lib/
COPY --from=pdf-tools /tmp/qpdf-12.3.2/LICENSE.txt /tmp/qpdf-12.3.2/NOTICE.md /usr/share/licenses/qpdf/
COPY --from=pdf-tools /tmp/typst-x86_64-unknown-linux-musl/LICENSE /tmp/typst-x86_64-unknown-linux-musl/NOTICE /usr/share/licenses/typst/
RUN cd /app/assets/fonts && sha256sum -c SHA256SUMS
USER eyadex
# The launcher is mandatory: it zeroes the core limit the renderer children inherit, and the dump policy
# check fails closed without it. It execv's its first argument without searching PATH, so node is absolute.
ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/pdf-limit-launcher"]
EXPOSE 3002
# Liveness only: /health/ready pings the pools, and a database blip must not restart the container.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3002/health >/dev/null || exit 1
# `eyadex-runtime`: workspace packages resolve to their built dist/. No --env-file: the environment comes
# from the orchestrator only.
CMD ["/usr/local/bin/node", "--conditions=eyadex-runtime", "dist/main.js"]
