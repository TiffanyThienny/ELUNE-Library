# Elunè API — production image (Linux). Build context: the backend/ folder.
#   docker build -t elune-api ./backend
# Includes Tesseract (Indonesian + English) and poppler's pdftoppm, so OCR of scanned
# PDFs works on Linux. Secrets are NOT baked in: pass them as runtime environment variables.
# Database migrations are NOT run automatically; run them as a separate, approved step:
#   npx prisma migrate deploy

FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci
COPY prisma ./prisma
RUN npx prisma generate
COPY tsconfig.json ./
COPY src ./src
RUN npx tsc -p tsconfig.json

FROM node:22-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends \
      openssl ca-certificates gosu poppler-utils tesseract-ocr tesseract-ocr-ind tesseract-ocr-eng \
  && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    PORT=5050 \
    UPLOAD_DIR=/data/uploads \
    TESSERACT_PATH=/usr/bin/tesseract \
    PDFTOPPM_PATH=/usr/bin/pdftoppm \
    OCR_ENGINE=tesseract
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY prisma ./prisma
COPY --from=build /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=build /app/dist ./dist
COPY scripts ./scripts
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
# Strip any CRLF (when built from Windows) and prepare /data for non-root `node`.
RUN sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh \
  && chmod +x /usr/local/bin/docker-entrypoint.sh \
  && mkdir -p /data/uploads/narration \
  && chown -R node:node /data /app
EXPOSE 5050
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "dist/server.js"]
