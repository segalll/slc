# Trixie provides glibc >= 2.38, required by the prebuilt WebTransport QUIC addon.
FROM node:24-trixie-slim AS builder

WORKDIR /app

COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:24-trixie-slim AS production

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev \
    && node --input-type=module -e "await import('@fails-components/webtransport-transport-http3-quiche')" \
    && npm cache clean --force
COPY --from=builder /app/build ./build
COPY --from=builder /app/dist ./dist
RUN chown -R node:node /app

USER node

EXPOSE 9001
EXPOSE 9002/udp

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "import('http').then(h => h.get('http://localhost:9001', r => process.exit(r.statusCode === 200 ? 0 : 1)))" || exit 1

CMD ["npm", "start"]
