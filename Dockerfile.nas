# All-in-one NAS image: Next.js frontend, FastAPI backend, and the Java runtime
# for JDownloader. JDownloader itself is not baked in: the backend downloads the
# official jar into /data/jd2 on first start and JD2 keeps itself updated there.
FROM node:22-bookworm-slim AS web
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ENV NODE_ENV=production
RUN npm run build

FROM eclipse-temurin:17-jre AS java

FROM python:3.12-slim-bookworm
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PIP_NO_CACHE_DIR=1 \
    NODE_ENV=production \
    JAVA_HOME=/opt/java/openjdk PATH=/opt/java/openjdk/bin:/usr/local/bin:/usr/bin:/bin \
    BACKEND_INTERNAL_URL=http://127.0.0.1:8000 \
    SINGLE_USER=true JD2_LOCAL_ENABLED=true JD2_HOME=/data/jd2 \
    SQLITE_PATH=/data/db/aiogames.db

RUN apt-get update \
    && apt-get install -y --no-install-recommends curl tini libstdc++6 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=java /opt/java/openjdk /opt/java/openjdk
COPY --from=web /usr/local/bin/node /usr/local/bin/node

WORKDIR /srv/backend
COPY backend/requirements.txt ./
RUN pip install -r requirements.txt

# DataNodes resolver (backend/app/datanodes.py): invisible_playwright, the
# stealth Firefox Byparr uses, pinned to the Playwright release it is built
# for. The browser is fetched here so the container never downloads it at
# runtime. Kept in its own layer; it rarely changes.
RUN pip install "invisible-playwright==0.45.*" "playwright==1.64.*" \
    && apt-get update \
    && apt-get install -y --no-install-recommends libatomic1 \
    && python -m playwright install-deps firefox \
    && python -m invisible_playwright fetch \
    && rm -rf /var/lib/apt/lists/*
COPY backend/app ./app

WORKDIR /srv/web
COPY --from=web /app/.next/standalone ./
COPY --from=web /app/.next/static ./.next/static
COPY --from=web /app/public ./public
# "import-mongo" (docker/nas-entrypoint.sh), run once to leave MongoDB behind.
COPY scripts/import-mongo.mjs ./scripts/import-mongo.mjs
COPY src/lib/sqlite ./src/lib/sqlite

COPY docker/nas-entrypoint.sh /usr/local/bin/nas-entrypoint
RUN sed -i 's/\r$//' /usr/local/bin/nas-entrypoint && chmod +x /usr/local/bin/nas-entrypoint

VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
    CMD curl -fsS http://127.0.0.1:3000/api/health && curl -fsS http://127.0.0.1:8000/api/health
# -g forwards signals to the whole process group so JD2 can save its list.
ENTRYPOINT ["tini", "-g", "--", "nas-entrypoint"]
