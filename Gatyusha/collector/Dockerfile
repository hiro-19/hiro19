FROM node:22.23.2-bookworm-slim
WORKDIR /app
COPY collector/package.json collector/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY collector/*.mjs collector/schema.sql ./
COPY LICENSE /app/LICENSE
USER node
ENV HOST=0.0.0.0 PORT=18910 NODE_ENV=production
EXPOSE 18910
CMD ["node","main.mjs"]
