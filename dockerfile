FROM node:24-alpine as builder

WORKDIR /app

COPY package*.json .
RUN npm ci
COPY . .

RUN npx prisma generate
RUN npm run build

from node:24-alpine as production

WORKDIR /app

COPY package*.json .
RUN npm ci --omit=dev

COPY --from=builder /app/dist/src .
COPY --from=builder /app/entrypoint.sh .
COPY --from=builder /app/wait-for.js .
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/prisma.config.ts .

RUN npx prisma generate

EXPOSE 5000

RUN chmod +x ./entrypoint.sh


RUN addgroup -S appgroup && adduser -S appuser -G appgroup
USER appuser

ENTRYPOINT ["./entrypoint.sh"]
CMD ["node", "./main.js"]