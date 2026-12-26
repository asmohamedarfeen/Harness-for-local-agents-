# Air-gapped multi-stage build for lc-server (Rust daemon)
# Requires pre-vendored crates (rust_daemon/.cargo + rust_daemon/vendor) in offline environments.
FROM rust:1.85-slim-bookworm AS builder

WORKDIR /src
COPY rust_daemon/ ./

RUN cargo build --release --offline -p lc-server

FROM debian:bookworm-slim AS runtime

RUN groupadd -r -g 10001 localcodex \
    && useradd -r -u 10001 -g localcodex -M -s /usr/sbin/nologin localcodex \
    && mkdir -p /app/config /app/contracts /data/artifacts /data/audit /data/sandbox \
    && chown -R 10001:10001 /app /data

COPY --from=builder /src/target/release/lc-server /usr/local/bin/lc-server

ENV LC_HOST=0.0.0.0 \
    LC_PORT=8080 \
    LC_DEV_AUTH=0 \
    HF_HUB_OFFLINE=1 \
    TRANSFORMERS_OFFLINE=1 \
    DO_NOT_TRACK=1

USER 10001:10001

EXPOSE 8080

ENTRYPOINT ["/usr/local/bin/lc-server"]
