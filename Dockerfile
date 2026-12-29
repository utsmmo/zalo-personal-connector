# Node 22.15+: Zalo history sync data is zstd-compressed and node:zlib decompresses zstd from 22.15 on.
FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src src
ENV CONNECTOR_HOST=0.0.0.0 NODE_ENV=production
USER node
CMD ["node", "src/index.js"]
