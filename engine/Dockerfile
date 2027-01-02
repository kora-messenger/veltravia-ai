# The Veltravia browser engine, in a container.
#
# This image is the Python Playwright service the TypeScript API talks to. It is deliberately
# separate from the API image at the repo root: the browser needs Chromium and its system libraries,
# the API needs neither, and combining them would put a browser in the request path of every other
# endpoint.
#
# The base is plain Python rather than Playwright's own image because the engine requires Python 3.11
# and Playwright's published images for this version are 3.10. Chromium is installed here instead,
# with the OS libraries it needs, and the client library is pinned to the version that browser was
# built for.
FROM python:3.11-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    VELTRAVIA_BROWSER_FILES_DIR=/var/lib/veltravia/browser-files

WORKDIR /app

# Dependency layer first, so a source edit does not reinstall the world. Playwright is installed
# before the engine so `playwright install --with-deps` can run as root and its apt lists can go.
COPY engine/pyproject.toml /app/pyproject.toml
COPY engine/src /app/src

# Playwright's CLI is a Node binary and needs libatomic before it can install anything, including
# the system libraries it would otherwise install for Chromium. Slim images do not carry it.
RUN apt-get update \
  && apt-get install -y --no-install-recommends libatomic1 ca-certificates \
  && find /var/lib/apt/lists -mindepth 1 -delete

RUN pip install --no-cache-dir /app "playwright==1.66.1" \
  && playwright install --with-deps chromium \
  && find /var/lib/apt/lists -mindepth 1 -delete

# Chromium runs as an unprivileged user, so the sandbox it cannot use is disabled in the launch
# arguments the engine already passes (--no-sandbox). The user still cannot write the image.
RUN useradd --create-home --uid 10001 veltravia \
  && mkdir -p /var/lib/veltravia/browser-files \
  && chown -R veltravia:veltravia /var/lib/veltravia /ms-playwright
USER veltravia

# One process, because sessions and approvals live in this process's memory. A second worker would
# be a second set of sessions that the first cannot see.
EXPOSE 8000

# Readiness, not liveness: this answers 503 when Chromium or the engine token is missing, which is
# exactly when a load balancer should keep traffic away.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/ready', timeout=4).status == 200 else 1)"

# exec form, so SIGTERM reaches uvicorn and the shutdown handler that closes every browser session.
CMD ["uvicorn", "veltravia_engine.app:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1", "--no-access-log"]
