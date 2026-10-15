# syntax=docker/dockerfile:1

# ---- build stage: all deps, generate Prisma client, compile ----
FROM node:24-alpine AS build
WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .
RUN npx prisma generate && npm run build

# ---- runtime stage: prod deps + compiled output ----
FROM node:24-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production

# RDS CA bundle. On AWS: PG_SSL_CA=/certs/rds-global-bundle.pem
ADD https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /certs/rds-global-bundle.pem
RUN chmod 755 /certs && chmod 644 /certs/rds-global-bundle.pem

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Prisma client lives in node_modules/.prisma (prisma-client-js), so regenerate
# after the prod install. Schema/config copied before dist so code changes
# don't invalidate this layer.
COPY prisma ./prisma
COPY prisma.config.ts ./
RUN npx prisma generate

COPY --from=build /app/dist/src ./
COPY entrypoint.sh wait-for.js ./
RUN chmod 755 entrypoint.sh

USER node
EXPOSE 5000
ENTRYPOINT ["./entrypoint.sh"]
CMD ["node", "main.js"]