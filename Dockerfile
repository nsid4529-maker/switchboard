FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-fund
COPY src/browser-call.js src/browser-call.js
RUN npm run build
RUN npm prune --omit=dev --no-fund

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 DATA_DIR=/data
COPY package.json server.mjs ./
COPY src/ src/
COPY examples/datasets/ examples/datasets/
COPY public/ public/
COPY --from=build /app/public/voice-client.js public/voice-client.js
COPY --from=build /app/node_modules/ node_modules/
CMD ["node", "server.mjs"]
