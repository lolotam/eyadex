FROM python:3.12-alpine@sha256:e064671ca452259bab50e8e2c7bd896e39e9a343bb06ca25234adf6fe18d0fc7 AS outline-tools
COPY docs/superpowers/plans/evidence/2026-11-05-invoice-template/outline-requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir --only-binary=:all: --no-deps --require-hashes -r /tmp/requirements.txt

FROM node:24-alpine@sha256:44fce696f38ba8c987c4db89954051000bbd05ffd8d8659ba15ed4a8602e937f
RUN apk add --no-cache g++ cmake ninja pkgconf openssl-dev zlib-dev jpeg-dev freetype-dev fontconfig-dev libpng-dev curl
WORKDIR /probe
ARG PROBE=docs/superpowers/plans/evidence/2026-11-04-pdf-reproduction
COPY ${PROBE}/build-tools.sh ./
RUN sh build-tools.sh
COPY ${PROBE}/package.json ${PROBE}/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
# Download budget of this image (#250): the job's limit is 25 minutes. --max-time bounds one attempt;
# --retry-max-time is the moment, counted from the first attempt, after which a failure is not retried, and
# curl reads it before it sleeps --retry-delay. A small file therefore costs at most 95 s (30 + 5 + 60):
# quick failures get five retries, and a transfer cut at 60 s is not retried.
RUN mkdir /fonts && \
    curl --retry 5 --retry-all-errors --retry-delay 5 --connect-timeout 15 --max-time 60 --retry-max-time 30 -fsSL https://raw.githubusercontent.com/google/fonts/fffdadf0f0c9cc1ec8b407063424a8bfbee05611/ofl/amiri/Amiri-Regular.ttf -o /fonts/Amiri-Regular.ttf && \
    curl --retry 5 --retry-all-errors --retry-delay 5 --connect-timeout 15 --max-time 60 --retry-max-time 30 -fsSL https://raw.githubusercontent.com/google/fonts/fffdadf0f0c9cc1ec8b407063424a8bfbee05611/ofl/amiri/Amiri-Bold.ttf -o /fonts/Amiri-Bold.ttf && \
    curl --retry 5 --retry-all-errors --retry-delay 5 --connect-timeout 15 --max-time 60 --retry-max-time 30 -fsSL https://raw.githubusercontent.com/google/fonts/fffdadf0f0c9cc1ec8b407063424a8bfbee05611/ofl/amiri/OFL.txt -o /fonts/OFL.txt && \
    echo 'ab391c4147d054c48976e98322ad0eefe1427aa0e0502a12a4c75d80a70cfcd7  /fonts/Amiri-Regular.ttf' | sha256sum -c - && \
    echo 'cfccb794268e7d573d857e6d6a67f89cf8a053e8ffd85dfa0c8ec1bb36fc4827  /fonts/Amiri-Bold.ttf' | sha256sum -c -
# An archive above 17 MB gets a second attempt when the first is cut at 120 s, and costs at most 250 s
# (125 + 5 + 120): a steady transfer above 146 KB/s (164 KB/s for qpdf, in build-tools.sh) finishes where
# 60 s cut it. Six slow downloads end within 14 min 40 s, which leaves 10 min 20 s of the job's 25 minutes
# for the build and its tests.
RUN curl --retry 3 --retry-all-errors --retry-delay 5 --connect-timeout 15 --max-time 120 --retry-max-time 125 -fsSL https://github.com/typst/typst/releases/download/v0.15.1/typst-x86_64-unknown-linux-musl.tar.xz -o /tmp/typst.tar.xz && \
    echo 'a6d077d0a95eed5a2eba715b2dae06be954f624ccbf85758a03f389ded33118c  /tmp/typst.tar.xz' | sha256sum -c - && \
    tar -xJf /tmp/typst.tar.xz -C /opt
COPY ${PROBE}/qpdf-memory.cc ./
RUN g++ -O2 -std=c++17 qpdf-memory.cc -lqpdf -o /usr/local/bin/qpdf-memory
COPY ${PROBE}/*.mjs ./
COPY docs/superpowers/plans/evidence/2026-11-04-pdf-corpus.json ./corpus.json
COPY docs/superpowers/plans/evidence/2026-11-05-invoice-template/*.mjs ./invoice/
COPY --from=outline-tools /usr/local /usr/local
COPY docs/superpowers/plans/evidence/2026-11-05-invoice-template/*.py ./invoice/
CMD ["sh", "-c", "node run.mjs && node run-marked.mjs && node invoice/run.mjs"]
