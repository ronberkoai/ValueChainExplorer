# The live app in one container: the built web pages, the API, and the refreshes it runs on a schedule (vce live).
# finkit is private, so the build needs a token that can read it: see "On a server" in README.md.
FROM node:22-slim AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

# the full Python image has git, which finkit is installed with
FROM python:3.13 AS backend
RUN pip install --no-cache-dir "uv==0.11.*"
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_NO_DEV=1 UV_PYTHON_DOWNLOADS=never
WORKDIR /app/backend
COPY backend/pyproject.toml backend/uv.lock ./
# the token is given to git for this step only, and never stored in the image
RUN --mount=type=secret,id=finkit_token,required=true \
    GIT_CONFIG_COUNT=1 \
    GIT_CONFIG_KEY_0="url.https://x-access-token:$(cat /run/secrets/finkit_token)@github.com/.insteadOf" \
    GIT_CONFIG_VALUE_0="https://github.com/" \
    uv sync --locked --no-install-project --no-cache
COPY backend/ ./
RUN uv pip install --no-deps --no-cache -e .

FROM python:3.13-slim
WORKDIR /app/backend
COPY --from=backend /app/backend ./
COPY --from=web /web/dist /app/web/dist
ENV PATH=/app/backend/.venv/bin:$PATH PYTHONUNBUFFERED=1
ENV VCE_DB=/data/vce.sqlite3 VCE_CACHE=/data/cache/edgar VCE_DAMODARAN=/data/cache/damodaran
RUN useradd --uid 1000 app && mkdir /data && chown app /data
USER app
VOLUME /data
EXPOSE 8000
HEALTHCHECK --start-period=60s CMD python -c "import urllib.request as u; u.urlopen('http://127.0.0.1:8000/healthz', timeout=5)"
# only Caddy can reach this port (compose.yaml), so its word on the visitor's address is taken
CMD ["vce", "live", "--host", "0.0.0.0", "--proxy", "*"]
