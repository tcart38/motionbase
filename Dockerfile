# ── Stage 1: build frontend ──────────────────────────────────────────────────
FROM node:22-alpine AS frontend-builder

WORKDIR /app/frontend
COPY frontend/package.json frontend/package-lock.json* ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

# ── Stage 2: whisper.cpp (local speech-to-text for motionbase_get_transcript) ────
# whisper.cpp instead of faster-whisper because the runtime image is Alpine (musl) and faster-whisper's
# ctranslate2 only ships glibc wheels. CPU only, no Python dependencies, a few MB of binary.
# Build with --build-arg WHISPER_MODEL=none to leave transcription out (or mount your own model, see docs/MCP.md).
FROM alpine:3.20 AS whisper
ARG WHISPER_CPP_VERSION=v1.7.6
ARG WHISPER_MODEL=base-q5_1
RUN apk add --no-cache build-base cmake git curl
RUN git clone --depth 1 --branch ${WHISPER_CPP_VERSION} https://github.com/ggml-org/whisper.cpp /src
WORKDIR /src
# Portable binary (no -march=native); AVX2 on x86-64, which every CPU of the last decade has
RUN FLAGS="-DGGML_NATIVE=OFF"; [ "$(uname -m)" = "x86_64" ] && FLAGS="$FLAGS -DGGML_AVX2=ON -DGGML_FMA=ON -DGGML_F16C=ON"; \
    cmake -B build -DBUILD_SHARED_LIBS=OFF -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF $FLAGS && \
    cmake --build build -j"$(nproc)" --config Release --target whisper-cli
RUN mkdir -p /out && cp build/bin/whisper-cli /out/ && \
    if [ "$WHISPER_MODEL" != "none" ]; then \
      curl -fL --retry 3 -o /out/model.bin "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-${WHISPER_MODEL}.bin"; \
    fi

# ── Stage 3: runtime ──────────────────────────────────────────────────────────
FROM node:20-alpine AS runtime

# Install ffmpeg, Python, and yt-dlp
RUN apk add --no-cache ffmpeg python3 py3-pip && \
    pip3 install --no-cache-dir --break-system-packages yt-dlp

WORKDIR /app

# Install backend deps
COPY backend/package.json backend/package-lock.json* ./
RUN npm install --frozen-lockfile 2>/dev/null || npm install --omit=dev

# Copy backend source
COPY backend/src ./src

# MCP server for Claude (run with: docker exec -i <container> node /app/mcp/index.js)
WORKDIR /app/mcp
COPY mcp/package.json mcp/package-lock.json* ./
RUN npm ci --omit=dev
COPY mcp/index.js mcp/src.js mcp/http.js ./
WORKDIR /app

# Local speech-to-text: whisper.cpp binary and (unless built with WHISPER_MODEL=none) the model
COPY --from=whisper /out/ /opt/whisper/
RUN ln -s /opt/whisper/whisper-cli /usr/local/bin/whisper-cli

# Copy built frontend into backend's public dir
COPY --from=frontend-builder /app/frontend/dist ./public

ENV NODE_ENV=production \
    PORT=3001 \
    MEDIA_DIR=/media \
    DATA_DIR=/data \
    WHISPER_CPP_BIN=/usr/local/bin/whisper-cli \
    WHISPER_MODEL=/opt/whisper/model.bin

EXPOSE 3001

# Ensure data directory exists at runtime (volumes may not pre-create it)
CMD ["sh", "-c", "pip3 install -U --no-cache-dir --break-system-packages yt-dlp --quiet 2>/dev/null; mkdir -p $DATA_DIR/thumbnails && node src/index.js"]
