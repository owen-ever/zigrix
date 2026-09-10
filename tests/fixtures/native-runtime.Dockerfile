FROM node:24.16.0-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends g++ python3 git util-linux && rm -rf /var/lib/apt/lists/*
