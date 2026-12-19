FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      libreoffice-impress \
      poppler-utils \
      fonts-dejavu \
      fonts-liberation \
      fonts-crosextra-carlito \
      fonts-crosextra-caladea \
      fonts-noto-core \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server.js ./
COPY lib/ ./lib/
COPY public/ ./public/

RUN mkdir -p /data && chown node:node /data

USER node

ENV DATA_DIR=/data \
    PORT=8080 \
    HOME=/tmp

EXPOSE 8080

CMD ["node", "server.js"]
