FROM python:3.12-slim-bookworm

WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    LOCAL_DATA_DIR=/app/.local-data

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
# Playwright's bundled Node needs libatomic before it can install Chromium.
RUN apt-get update \
    && apt-get install -y --no-install-recommends libatomic1 \
    && rm -rf /var/lib/apt/lists/* \
    && python -m playwright install --with-deps chromium

COPY app ./app
COPY tests ./tests
COPY pytest.ini .

RUN mkdir -p /app/.local-data

EXPOSE 8000

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--reload"]
