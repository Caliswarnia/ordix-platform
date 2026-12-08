# The Ordix app: Node 22 plus the psql client the database layer uses and FFmpeg for video edits.
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl gnupg \
 && install -d /usr/share/postgresql-common/pgdg \
 && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
 && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update && apt-get install -y --no-install-recommends postgresql-client-16 ffmpeg \
 && apt-get purge -y curl gnupg && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*
WORKDIR /app
# The Anthropic SDK (the assistant) is the one npm dependency; install exactly what package-lock.json lists.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-fund --no-audit
COPY . .
RUN mkdir -p /data && chown node:node /data
USER node
ENV HOST=0.0.0.0 PORT=8800 SECRETS_FILE=/data/secrets.json MEDIA_DIR=/data/media TRUST_PROXY=1 SECURE_COOKIES=1
EXPOSE 8800
CMD ["sh", "-c", "node src/migrate.ts && exec node src/server.ts"]
