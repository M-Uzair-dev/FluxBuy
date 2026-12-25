# FluxBuy

> This project contains **0%** AI Generated Code.

> The documentation was written with the help of claude code.

A drop/flash-sale marketplace backend. Sellers list a product with a fixed quantity and a scheduled drop time. The moment it hits, the product is buyable by everyone at once. The interesting part isn't the CRUD around that — it's making sure that when a stampede of buyers hits a small stock number against a slow, unreliable payment provider, nothing gets oversold, nobody gets double-charged, and stock never silently vanishes if a worker dies mid-charge.

[Case study](https://uzairmanan.com/work/fluxbuy.html) · [The race condition between two BullMQ workers](https://uzairmanan.com/blog/fluxbuy-two-workers-one-order.html)

## What is FLuxBuy?

Most CRUD backends never have to deal with this for real:

- Hundreds of buyers reading and decrementing the same stock counter at once.
- Decrementing stock and creating an order without a gap two winners can both land in.
- A payment provider that's slow (1-4s) and fails 20% of the time on purpose — every part of the pipeline has to stay correct no matter what it does, including if the process dies before it responds at all.
- No memory to recover from. The mock provider lives inside the same Node process, so if it crashes mid-charge there's no external system left to ask "what happened." Reconciliation can only apply a policy, not recover the truth.

The order pipeline went through three real correctness bugs to get here — fixed and load-tested, not just patched and hoped for.

## Architecture

Redis holds the live stock and idempotency state. Postgres is an async projection — never on the hot path, never what correctness is checked against. A winning request hits Postgres exactly twice (one read, one insert) and never for stock.

An earlier synchronous version (lock → check pending order → reserve stock in a transaction → charge inline → second transaction) topped out around 70 concurrent buyers. This one's been load-tested at **900 concurrent winners against 900 units of stock, zero overselling**.

```mermaid
sequenceDiagram
    participant Client
    participant API as OrderService.placeOrder
    participant Redis
    participant Postgres
    participant Queue as BullMQ (payment)
    participant PaymentWorker
    participant CleanupWorker

    Client->>API: POST /order
    API->>Redis: SET order:lock NX EX 2
    API->>Postgres: one read - product + pending order
    API->>Redis: atomic stock reserve (Lua)
    alt insufficient stock
        API->>Postgres: upsert restock waitlist
        API-->>Client: 400
    else reserved
        API->>Postgres: create Order (PENDING)
        API->>Queue: enqueue charge-card job
        API-->>Client: 200, PENDING (ms)
    end

    Queue->>PaymentWorker: charge-card job
    PaymentWorker->>Postgres: claim - PENDING to PROCESSING
    alt claim lost
        PaymentWorker-->>Queue: no-op
    else claim won
        PaymentWorker->>PaymentWorker: chargeCard() - 1-4s, 20% failure
        PaymentWorker->>Postgres: finalize PROCESSING to PAID/FAILED
        alt FAILED
            PaymentWorker->>Redis: restore stock
            PaymentWorker->>Queue: notify restock waitlist
        end
    end

    loop every 10s
        CleanupWorker->>Postgres: find orders stuck >60s
        CleanupWorker->>Postgres: claim + finalize (UPDATE...RETURNING)
        CleanupWorker->>Redis: restore stock for claimed rows only
    end

    loop every 60s
        SyncWorker->>Redis: drain dirty-product set
        SyncWorker->>Postgres: write Product.quantity from Redis
    end
```

### The race this fixes

`PaymentWorker` (charges the card) and `CleanupWorker` (reconciles orders whose payment job never resolved) can both decide the fate of the same order. Early versions of both wrote finalized status unconditionally, keyed only by order id — whichever ran second clobbered the first, causing either a double stock-restore or a real oversell.

The fix: the claim lives in `Order.status`, arbitrated by a `PROCESSING` state. Every actor claims before acting via a conditional write, and only proceeds if it actually won. No second data store to keep in sync — lose Redis entirely and stock rebuilds from Postgres, the order state machine keeps running.

Verified, not just reasoned about: `scripts/order-race-test.js` deliberately starves the payment queue so jobs sit past `CleanupWorker`'s 60s window while still queued, forcing the collision open. At 400 buyers against 400 units, 127 orders got swept by cleanup mid-queue (confirmed by a "race fingerprint" — orders marked `FAILED` with no `Payment` row ever created), and `PaymentWorker` correctly backed off on all 127 via its claim check. Final accounting: 192 stock left + 208 paid = 400, exact, nothing stuck.

## A few things built from scratch here

- **HTTP cache** (`common/cache/cache.interceptor.ts`) — Redis-backed, stampede protection via a distributed lock with a renewing watchdog, stale-while-revalidate serving. A 200-concurrent burst on a cold cache produces exactly one DB query.
- **Rate limiter** (`common/guards/rateLimit.guard.ts`) — sliding-window-log over a Redis sorted set, one atomic Lua script, replacing `@nestjs/throttler`. Keys by user id when logged in, IP otherwise, so buyers sharing wifi during a drop don't throttle each other.
- **Idempotent orders** — retrying with the same `idempotencyKey` returns the real cached result instead of creating a second order.

## Stack

NestJS 11 · TypeScript · PostgreSQL (Prisma 7 + `@prisma/adapter-pg`) · Redis (`ioredis`) · BullMQ + Bull Board · Passport (local + Google OAuth2) · Argon2id · Docker

## API reference

Responses are wrapped as `{ success, data | error }` globally.

### Auth — `/auth`

| Method | Route                                    | Auth | Notes                                       |
| ------ | ---------------------------------------- | ---- | ------------------------------------------- |
| POST   | `/auth/signup`                           | —    | Auto-logs in, sends verification email      |
| POST   | `/auth/login`                            | —    | Argon2id                                    |
| GET    | `/auth/verifyEmail?token=`               | —    | One-time token                              |
| POST   | `/auth/forgot-password`                  | —    | Rate-limited 1/5min, always returns success |
| POST   | `/auth/resetPassword?token=`             | —    |                                             |
| POST   | `/auth/rotate`                           | —    | Refresh rotation with reuse detection       |
| GET    | `/auth/google` / `/auth/google/callback` | —    | OAuth flow                                  |
| GET    | `/auth/tokens/:uid`                      | —    | Exchange one-time uid for real tokens       |

### User — `/user`

| Method | Route      | Auth | Notes                  |
| ------ | ---------- | ---- | ---------------------- |
| GET    | `/user/me` | JWT  |                        |
| PATCH  | `/user/me` | JWT  | `name` / `bio` / `pfp` |

### Product — `/product`

| Method        | Route               | Auth        | Notes                                               |
| ------------- | ------------------- | ----------- | --------------------------------------------------- |
| POST          | `/product/new`      | JWT         | `price`/`quantity`/`dropTime` frozen after creation |
| GET           | `/product/`         | —           | Cursor-paginated, optional `?search=`, cached       |
| GET           | `/product/:id`      | —           | Cached                                              |
| PATCH         | `/product/:id`      | JWT (owner) | Only `name`/`description`/`imageUrl` editable       |
| GET           | `/product/saved`    | JWT         | Wishlist, cursor-paginated                          |
| POST / DELETE | `/product/:id/save` | JWT         | Wishlist add/remove                                 |

### Order — `/order`

| Method | Route        | Auth | Notes                                                        |
| ------ | ------------ | ---- | ------------------------------------------------------------ |
| POST   | `/order/`    | JWT  | Returns immediately with a `PENDING` order; payment is async |
| GET    | `/order/`    | JWT  | Own orders, `?page&pageSize`                                 |
| GET    | `/order/:id` | JWT  | Own order only — a non-owner gets 404, not 403               |

### Ops

`/queues` — Bull Board, all queues.

## Running it

Needs Node 20+, PostgreSQL, Redis.

```bash
npm install
cp .env.example .env   # fill in DB/Redis/SMTP/Google OAuth values
npx prisma migrate deploy
npm run start:dev
```

Or with Docker:

```bash
docker compose up --build
```

### Load & correctness tests

```bash
node scripts/order-test.js          # no overselling under moderate concurrency
node scripts/order-loadtest.js      # throughput at scale
node scripts/order-race-test.js     # forces the PaymentWorker/CleanupWorker collision
node scripts/cache-test.js          # stampede protection, cold vs warm latency
node scripts/signup-flood.js        # signup throughput
```

`Product.quantity` in Postgres lags real stock by up to 60s by design — these scripts read `stock:<productId>` from Redis directly, not Postgres.

## Project structure

```
src/
  auth/        Local + Google OAuth, token rotation
  user/        Profile
  product/     Listings, search, wishlist
  payment/     Mock payment provider, its own idempotency layer
  order/       The core domain: placeOrder + PaymentWorker + CleanupWorker + SyncWorker
  common/
    guards/        JwtGuard, GoogleAuthGuard, RateLimitGuard
    cache/          Redis-backed HTTP cache interceptor
    redis/ prisma/  Global providers
    email/          BullMQ-driven transactional email
    filters/ interceptors/ decorators/
scripts/     Load tests and correctness probes (see above)
prisma/      Schema + migrations
```

## Known limitations

- Single-Redis-instance locking everywhere (cache, rate limiter, order lock) — no Redlock quorum.
- No automated test suite; correctness is proven by the scripts above, not unit tests.
- Cache is TTL-only, no invalidation on write.
- A failed payment is currently terminal for the buyer — no retry/backoff yet.
- No alerting if a worker silently stops processing its queue.

## License

UNLICENSED. This is a personal project.
