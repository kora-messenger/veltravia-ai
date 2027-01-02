# The Veltravia browser engine, in a container.
#
# This image is the Python Playwright service the TypeScript API talks to. It is deliberately
# separate from the API image at the repo root: the browser needs Chromium and its system libraries,
# the API needs neither, and combining them would put a browser in the request path of every other
# endpoint.
#
# The base image is Playwright's own, pinned to the library version the engine is tested against, so
# the browser binary and the client library cannot drift apart. `playwright install` is not run here:
# the base image already carries the matching Chromium and its dependencies, which is the point of it.
FROM mcr.microsoft.com/playwright/python:v1.66.1-jammy

# The engine is a service, not a dev shell: no bytecode, unbuffered logs so a crash is visible.
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    VELTRAVIA_BROWSER_FILES_DIR=/var/lib/veltravia/browser-files

WORKDIR /app

# Dependency layer first, so a source edit does not reinstall the world.
COPY engine/pyproject.toml /app/pyproject.toml
COPY engine/src /app/src
# The library is pinned to the same version as the base image's browsers, so the client and the
# binary cannot drift. The browser itself is already in the base image; installing it again would
# download a second copy.
RUN pip install --no-cache-dir /app "playwright==1.66.1"

# Chromium runs as an unprivileged user, so the sandbox it cannot use is disabled in the launch
# arguments the engine already passes (--no-sandbox). The user still cannot write the image.
RUN useradd --create-home --uid 10001 veltravia \
  && mkdir -p /var/lib/veltravia/browser-files \
  && chown -R veltravia:veltravia /var/lib/veltravia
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
