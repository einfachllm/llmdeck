# Stay on a Python version the CI test matrix covers (3.10-3.13); bump base and matrix together.
FROM python:3.15-slim

LABEL org.opencontainers.image.title="LLMDeck" \
      org.opencontainers.image.description="Web dashboard to run, schedule and monitor LLM serving recipes (vLLM, SGLang, MLX, llama.cpp, ...)" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.source="https://github.com/einfachllm/llmdeck"

# Docker CLI only; the manager talks to the host daemon through the mounted socket.
COPY --from=docker:27-cli /usr/local/bin/docker /usr/local/bin/docker

WORKDIR /app
COPY requirements.txt .
# huggingface_hub ships the `hf` CLI so "Download from Hugging Face" works inside Docker too.
RUN pip install --no-cache-dir -r requirements.txt huggingface_hub
COPY llmdeck ./llmdeck
COPY examples ./examples
COPY LICENSE NOTICE ./

ENV DGXM_DB=/data/manager.db PYTHONUNBUFFERED=1
VOLUME /data
EXPOSE 8090
# Probes /healthz on the address and port the manager listens on (DGXM_HOST / DGXM_PORT, incl. tailscale).
HEALTHCHECK --interval=30s --timeout=8s --retries=3 \
  CMD ["python", "-m", "llmdeck.healthcheck"]
CMD ["python", "-m", "llmdeck.main"]
