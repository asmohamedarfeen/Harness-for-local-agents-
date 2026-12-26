# Air-gapped isolated Python sandbox worker (runs with --network none)
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HF_HUB_OFFLINE=1 \
    TRANSFORMERS_OFFLINE=1 \
    DO_NOT_TRACK=1

WORKDIR /sandbox

USER 65534:65534

ENTRYPOINT ["python3", "-I"]
