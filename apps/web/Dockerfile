FROM node:22-bookworm

WORKDIR /app

COPY package.json package-lock.json ./
COPY apps/web/package.json ./apps/web/
COPY scripts/install-hooks.mjs ./scripts/

RUN npm ci

COPY apps/web ./apps/web
COPY scripts/publish-geography.mjs scripts/publish-national-borders.mjs ./scripts/
COPY services/api/app/data/subdivisions ./services/api/app/data/subdivisions

EXPOSE 5173

CMD ["npm", "run", "dev", "-w", "web", "--", "--host", "0.0.0.0", "--port", "5173"]
