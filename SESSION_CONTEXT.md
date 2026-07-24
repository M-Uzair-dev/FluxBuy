# FluxBuy Backend — Session Context

## Project
NestJS + Prisma (PostgreSQL) backend called FluxBuy. Learning project — teacher/reviewer role only, no writing code for the user (auxiliary tooling/scripts are an exception — those get written directly, see Key Decisions).

## Teaching Style
- Explain concepts simply before asking the user to implement
- Give hints when stuck, not solutions
- Review code after user writes it, point out bugs and improvements
- One concept at a time

## What's Been Built

### Auth — COMPLETE for this phase
- `POST /auth/login` — local login with email + password (Argon2id verify)
- `POST /auth/signup` — local signup, auto-logs in on success (returns tokens), triggers verification email via queue
- `GET /auth/verifyEmail?token=...` — verifies email, marks user as verified, deletes token (atomic transaction)
- `POST /auth/forgot-password` — accepts email via body, generates RESET_TOKEN, sends reset email via queue (silent failure if user not found)
- `POST /auth/resetPassword?token=...` — accepts new password in body, token in query, hashes password + resets atomically
- `POST /auth/rotate` — body `{ refreshToken }` (`RefreshDto`), returns new `{ accessToken, refreshToken }` via rotation (old refresh token deleted, reuse detection wipes all sessions if an already-rotated token is replayed)
- `GET /auth/google` — starts Google OAuth flow (`GoogleAuthGuard`)
- `GET /auth/google/callback` — Google redirects here; on success, generates tokens, stores them in Redis under a random `uid` (60s TTL), then 302-redirects the browser to `FRONTEND_URL/auth/google/:uid` via `@Res() res.redirect(...)`
- `GET /auth/tokens/:uid` — frontend exchanges the `uid` for `{ accessToken, refreshToken }`; Redis key is read with `getdel`-style (get + del) for one-time use, throws `UnauthorizedException` if missing/expired
- All return `{ user, accessToken, refreshToken }` for auth endpoints (rotate returns just the token pair)
- Rate limiting: `@nestjs/throttler` was fully removed this session, replaced with a custom `RateLimitGuard` — see **Rate Limiting** section below. `AuthController` has a class-level `@RateLimit(10, 600_000)` override (10/10min), `forgotPassword` has a stricter method-level `@RateLimit(1, 300_000)` (1/5min, overrides the class-level per Nest's handler-then-class `Reflector` precedence)

### AuthService
- `localLogin`, `localSignup`, `verifyEmail`, `forgotPassword`, `resetPassword`, `refreshTokens`, `googleLogin`, `getTokens`
- Owns all `prisma.$transaction` calls — passes `tx` down to TokenService and UserService
- Injects `PrismaService` directly for transaction ownership; injects `'REDIS_CLIENT'` and `ConfigService` for the Google OAuth one-time-code handoff
- `refreshTokens(refreshToken)` — thin pass-through to `tokenService.rotateTokens`
- `localLogin`/`localSignup`/`resetPassword` use `argon2.hash` / `argon2.verify` (Argon2id, default params) — **gotcha: `argon2.verify(hash, plain)`, hash first** (opposite of bcrypt's `compare(plain, hash)`)
- `googleLogin(googleUser)` — looks up by `googleId` (via UserService), falls back to email match (links existing account by setting `googleId`, does NOT change `loginType`), else creates new user with `loginType: 'GOOGLE'`, `emailVerified: true`; generates tokens, stores them in Redis (`tokens-uid-<randomUUID>`, `EX 60`), returns the frontend redirect URL (string) — does NOT call `prisma` directly, goes through UserService
- `getTokens(uid)` — reads + deletes the Redis key in one shot (one-time use), `JSON.parse`s and returns the token pair, or throws `UnauthorizedException` if missing/expired

### Token
- `TokenService.generateTokens(id)` — generates access token (15m) and refresh token (TTL from env)
- `TokenService.verifyJwt(token)` — verifies JWT, used by `JwtGuard` and (inline, independently) by `RateLimitGuard`
- `TokenService.generateVerificationToken(userId)` — deletes old VERIFICATION_TOKENs, generates randomBytes(32), stores SHA-256 hash in DB, returns raw token
- `TokenService.verifyVerificationToken(token, tx)` — hashes token, looks up by hash + type, checks expiry, deletes record, returns userId
- `TokenService.generateResetToken(userId)` — same pattern as verification token but type RESET_TOKEN, TTL from `PASSWORD_RESET_TOKEN_TTL_SECONDS`
- `TokenService.verifyResetToken(token, tx)` — same pattern as verifyVerificationToken but for RESET_TOKEN
- `TokenService.rotateTokens(refreshToken)` — verifies JWT, looks up hash + `type: REFRESH_TOKEN`; if not found, calls `deleteAllRefreshTokens(decoded.sub)` (reuse detection — wipes all refresh tokens for that user) and throws; if expired, throws; otherwise deletes the old token + generates new tokens atomically in `prisma.$transaction`
- `TokenService.deleteAllRefreshTokens(userId)` — `deleteMany` where `type: REFRESH_TOKEN`
- `TokenService.cleanTokens()` — `@Interval(TOKEN_CLEANUP_CRON_INTERVAL_MS || 600000)`, deletes all `Token` rows (any type) where `expiresAt < now`
- `generateTokens(id, tx = this.prisma)` — accepts optional `tx: Prisma.TransactionClient` so rotation can create the new refresh token in the same transaction as the old one's deletion
- Access token payload: `{ sub: id, type: 'access' }`
- Refresh token is hashed with SHA-256 before storing in DB
- All token methods that mutate accept `tx: Prisma.TransactionClient` — transaction owned by AuthService (or self-managed for `rotateTokens`)
- `TokenModule` is NOT global — any module needing `TokenService` must import `TokenModule` directly or import `GuardModule` (which re-exports it)

### User
- `UserService`: `getUserFromEmail`, `getUserFromEmailWithPassword`, `getUserFromId`, `createLocalUser`, `verifyUserEmail`, `updateUserPassword`, `getUserFromGoogleId`, `updateUsersGoogleId`, `createGoogleUser`
- All read queries omit password except `getUserFromEmailWithPassword`
- `verifyUserEmail(userId, tx)` — updates emailVerified: true, returns { id, emailVerified }
- `updateUserPassword(userId, hashedNewPassword, tx)` — updates password, omits password from return
- `getUserFromGoogleId(googleId)` / `updateUsersGoogleId(userId, googleId)` / `createGoogleUser(name, email, googleId)` — Google OAuth helpers, all omit password; `updateUsersGoogleId` also sets `emailVerified: true`; `createGoogleUser` sets `emailVerified: true` (loginType left at schema default `LOCAL` — known minor inconsistency, not yet fixed)
- `GET /user/me` — protected route, returns current user

### Folder reorg — everything cross-cutting moved under `src/common/`
This session, the user moved `guards/`, `interceptors/`, `filters/`, `decorators/`, `cache/`, plus `prisma/`, `redis/`, `email/`, `workers/` all under `src/common/`, using VSCode's move-with-auto-import-update. Verified clean afterward: no stale relative imports anywhere, and `nest-cli.json`'s asset path was already correctly updated to `common/email/templates/**/*`. Domain modules (`auth/`, `user/`, `product/`, `payment/`, `order/`) stayed at `src/` root — the working distinction is "genuinely cross-domain infra" (common/) vs "belongs to one specific domain" (its own top-level folder). See the reconciliation worker below for a case where this distinction mattered (`cleanupWorker` was almost placed under `common/workers/`, but correctly moved into `order/` since it's permanently order-specific).

### Guards
- `JwtGuard` (`src/common/guards/jwt.guard.ts`) — verifies bearer token, calls `tokenService.verifyJwt`, checks `payload.type === 'access'`, sets `req.user = { id: payload.sub }`
- `GuardModule` (`src/common/guards/guard.module.ts`) — imports `TokenModule`, re-exports `TokenModule`, provides + exports `JwtGuard`, `GoogleAuthGuard`, `RateLimitGuard`
- Any module that needs one of these guards imports `GuardModule`
- `GoogleAuthGuard` — `extends AuthGuard('google')`, used on `/auth/google` and `/auth/google/callback`
- `RateLimitGuard` — see **Rate Limiting** section below

### Decorators
- `CurrentUserId` (`src/common/decorators/currentUser.decorator.ts`) — param decorator, reads `req.user.id` from request
- `RateLimit(limit, windowMs)` (`src/common/decorators/rate-limit.decorator.ts`) — method/class decorator, see **Rate Limiting**

### Interceptors
- `ResponseInterceptor` (global) — wraps all success responses: `{ success: true, data: <response> }`

### Filters
- `GlobalExceptionFilter` (global) — catches all exceptions, returns `{ success: false, error: message }`
- `PrismaExceptionFilter` (global) — catches `PrismaClientKnownRequestError`, maps Prisma codes to HTTP responses
- Registered BEFORE GlobalExceptionFilter so it takes priority
- Codes handled: P2025 (404), P2002 (409), P2003 (400), P2000 (400)
- **Message-swallowing bug — FIXED (2026-07-14)**: `GlobalExceptionFilter` used to assume `exception.getResponse()` is always `{ message: string }`. That broke for exceptions whose response body is a raw string (e.g. Nest's old `ThrottlerException`) or an object with a different shape (e.g. the custom `ValidationPipe` exceptionFactory's `{ success, errors }`) — `data.message` came back `undefined` and `JSON.stringify` silently dropped the key, so clients saw `{"success":false}` with zero information. Now handles both shapes.

### Validation
- `ValidationPipe` global with `whitelist: true`, `transform: true`
- Custom `exceptionFactory` returns `{ success: false, errors: { fieldName: [messages] } }`
- Query params validated via DTO classes with `@Query() data: SomeDto` (no field name in decorator)

### Google OAuth Strategy
- `GoogleStrategy` (`src/auth/strategies/google.strategy.ts`) — `PassportStrategy(Strategy, 'google')` from `passport-google-oauth20`
- Reads `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_CALLBACK_URL` via `ConfigService.getOrThrow` (works because `ConfigModule.forRoot({ isGlobal: true })`)
- `scope: ['email', 'profile']`
- `validate()` extracts `{ googleId, name, email, profileImage }` from the Google profile (`photos[0]?.value` guarded with `?.`) and calls `done(null, ...)` — this becomes `req.user` in the callback route
- `AuthModule` registers `PassportModule.register({ defaultStrategy: 'google' })` and provides `GoogleStrategy`

### DTOs (auth)
- `LoginDto`, `SignupDto` — body
- `VerifyEmailDto` — query (`@IsString`, `@IsNotEmpty`)
- `ForgotPasswordDto` — body (`@IsEmail`)
- `ResetPasswordDto` — body (`@IsString`, `@MinLength(6)`)
- `ResetPasswordQueryDto` — query (`@IsString`, `@IsNotEmpty`)
- `RefreshDto` — body (`@IsString`, `@IsNotEmpty`) — `refreshToken`
- `getTokensDto` — param (`uid`), used by `GET /auth/tokens/:uid`

### Redis
- `RedisModule` (`src/common/redis/redis.module.ts`) — global, custom provider with token `'REDIS_CLIENT'`, exposes raw `ioredis` instance, `new Redis()` with no args (defaults to `localhost:6379`, no explicit config wiring yet — a known gap)
- Inject with `@Inject('REDIS_CLIENT') private readonly redis: Redis`
- `@nestjs/cache-manager` / `cache-manager-redis-yet` packages are unused in the codebase (replaced by the custom `CacheInterceptor`) but still in `package.json` — not yet uninstalled

### Email / BullMQ
- `EmailModule` (`src/common/email/`) — `EmailService` with `sendEmail`, `sendVerificationEmail`, `sendResetEmail`
- Templates at `src/common/email/templates/` — `verify-email.html`, `reset-password.html`
- `nest-cli.json` assets: `{ "include": "common/email/templates/**/*", "outDir": "dist/src/" }`
- SMTP config via env: `MAIL_HOST`, `MAIL_PORT`, `MAIL_USER`, `MAIL_PASS`, `MAIL_FROM`
- `FRONTEND_URL` env var used to build links
- Workers at `src/common/workers/emailWorkers/` — `email.processor.ts` + `email.module.ts`
- `EmailProcessor` handles `send-verification` and `send-reset` job names, concurrency 10
- `BullModule.forRoot` in AppModule with Redis connection
- Bull Board UI at `/queues` — registered via `@bull-board/nestjs` + `@bull-board/express`

### Product — COMPLETE
- `ProductService` (`src/product/product.service.ts`):
  - `addProduct` — validates `dropTime` must be in the future (`BadRequestException` otherwise)
  - `getProducts` — cursor-based pagination (`take: pageSize+1`, pop last item to compute `hasNextPage`/`nextCursor`), `orderBy: createdAt desc`, includes `user: { name, pfp }`
  - `getProductById` — includes `user: { name, pfp }`
  - `editProduct` — ownership check (`ForbiddenException` if not owner), only `name`/`description`/`imageUrl` updatable
- Routes (`src/product/product.controller.ts`): `POST /product/new` (JwtGuard), `GET /product/` (public, paginated via `GetProductsDto`, custom `CacheInterceptor`), `GET /product/:id` (public, same custom `CacheInterceptor`), `PATCH /product/:id` (JwtGuard, `EditProductDto`)
- **Product immutability rule**: `price`, `quantity`, `dropTime` are frozen forever at creation — never editable. `name`/`description`/`imageUrl` are always editable, drop status irrelevant.

### Custom Cache Interceptor — COMPLETE and verified
`src/common/cache/cache.interceptor.ts` — Redis-backed, replaces `@nestjs/cache-manager`'s `CacheInterceptor` on `GET /product/` and `GET /product/:id`.

- **Cache key**: `<ControllerClass.name>:<req.path>:<route-param-value>` + `|key:value` for each sorted query param.
- **Cold-miss path**: atomic `SET 'lock'+cacheKey <uuid> NX EX 4` to acquire; watchdog `setInterval` (every 250ms) renews via ownership-checked Lua; `next.handle()` piped through `timeout(10000)`; `tap({ next, error })` writes `{ staleAt, data }` and releases the lock via ownership-checked atomic Lua either way. Waiters retry with exponential backoff + jitter (100ms base, ×2, 6 retries), failing open to `next.handle()` if retries exhaust.
- **Stale-while-revalidate path**: serves stale value immediately, separately tries `'stale-lock'+cacheKey`; winner triggers `next.handle()` via `.subscribe()` in the background.
- **Resilience**: gating logic wrapped in try/catch, falls back to `next.handle()` if Redis is unavailable.
- **Verified**: 200-concurrent burst against an uncached product produced exactly one DB query (via temporary Prisma query logging).
- **Known gaps**: no invalidation-on-write yet (TTL-only freshness); single-Redis-instance lock only (no Redlock quorum) — accepted for a learning project.

### Rate Limiting — COMPLETE, custom-built to replace `@nestjs/throttler`
Built this session specifically as a learning exercise (sliding-window-log algorithm, self-implemented). `@nestjs/throttler` and its `ThrottlerModule`/`ThrottlerGuard` registration were fully removed from `app.module.ts`.

- **⚠️ CURRENTLY SHORT-CIRCUITED**: `canActivate` is a bare `return true;` and the real implementation is commented out directly above it in `rateLimit.guard.ts`. This is **deliberate**, for load-testing convenience — not a forgotten TODO. Re-enable when load testing stops being the active concern.
- **`RateLimitGuard`** (`src/common/guards/rateLimit.guard.ts`) — registered globally via `{ provide: APP_GUARD, useClass: RateLimitGuard }` in `AppModule`. Requires `GuardModule` imported into `AppModule` (for `TokenService` — `RedisModule`'s `'REDIS_CLIENT'` is already global so needed no extra import).
- **Algorithm — sliding window log via Redis sorted sets + one Lua script**: `ZREMRANGEBYSCORE` (trim entries older than the window) → `ZADD` (score = `Date.now()`, member = `randomUUID()`, so concurrent requests never collide onto one entry) → `PEXPIRE` → `ZCARD` (return count), all as one atomic `EVAL` call. If count exceeds the limit, throw `HttpException('Too many requests', HttpStatus.TOO_MANY_REQUESTS)` (no built-in `TooManyRequestsException` exists in `@nestjs/common` — confirmed by checking `node_modules/@nestjs/common/exceptions/`).
- **Keying — hybrid, decided deliberately**: `req.user?.id` if a valid access token is present, else `req.ip`. Chosen over pure-IP because FluxBuy's core scenario is many legitimate buyers hitting the same drop simultaneously — if they share a network (dorm wifi, office NAT), IP-only limiting would throttle real buyers against each other.
- **Guard-ordering gotcha that shaped the design**: global guards run before controller/route-scoped guards in Nest, always. This means `RateLimitGuard`, if global, executes *before* `JwtGuard` even on protected routes — so it cannot rely on `req.user` being set. Fix: `RateLimitGuard` decodes the JWT itself (`tokenService.verifyJwt`, wrapped in try/catch, silently falling back to IP on any failure) rather than depending on `JwtGuard` having already run.
- **`@RateLimit(limit, windowMs)` decorator** (`src/common/decorators/rate-limit.decorator.ts`) — thin wrapper returning `SetMetadata(RATE_LIMIT_KEY, { limit, windowMs })`. Read in the guard via `this.reflector.getAllAndOverride(RATE_LIMIT_KEY, [context.getHandler(), context.getClass()])` — handler-level wins over class-level, matching Nest's own precedence rules for this pattern.
- **Bugs hit and fixed during the build** (all worth remembering as class-level lessons, not just this-feature lessons):
  - Decorator forgot to `return SetMetadata(...)` — first just called it and discarded the result, later returned a hardcoded `true` — decorators must return the actual thing produced.
  - `@UseGuards(RateLimitGuard)` was mistakenly also added on `AuthController` (and again on `forgotPassword`) on top of the already-global registration. Since Nest runs *every* guard in the merged list without deduplicating by class, this caused `canActivate` to run 2x (controller-level) or 3x (method-level) per single real request — each execution independently `ZADD`ing an entry, silently dividing the effective limit by 2 or 3. For `forgotPassword` at `limit: 1`, this meant the *first* legitimate request from any user would always get rejected, permanently. Fix: since the guard is global, no `@UseGuards(RateLimitGuard)` is ever needed anywhere — only `@RateLimit(...)` for overrides.
  - `limit`/`windowMs` were briefly stored as module-level `let` variables, reassigned per-request inside the singleton guard — a shared-mutable-state race across concurrent requests hitting different routes. Fixed by moving them to a local variable scoped to each `canActivate` call.
  - Lua script `ARGV` positions were initially mismatched (score/member swapped, one argument short) — fixed by explicitly tracing through what `ZADD key score member` needs positionally.

### Payment — COMPLETE
- `PaymentService` (`src/payment/payment.service.ts`) — mock payment, `chargeCard(cardNumber, cvc, expireDate, amount, orderId)`, 20% random failure rate + auto-fail on expired card, 1-4s delay, returns `'PAID' | 'FAILED' | 'PENDING'`
- Uses a real `Payment` table (`idempotencyKey`/`orderId` unique) as its own idempotency layer — a retry with the same `orderId` returns the existing terminal result (`PAID`/`PENDING`) instead of double-charging
- **Bug fixed this session**: the `catch` block for the `P2002` (duplicate `orderId`) case used to fall through into an unconditional `throw new InternalServerErrorException(...)` regardless of the existing payment's status — meaning a retry after a `FAILED` payment could never actually retry the charge, it just always 500'd. Fixed by properly scoping the throw to an `else` (only for genuinely unexpected errors), letting the `FAILED`-status case fall through to `record = existingPayment` and actually attempt `callPaymentProvider` again.
- **Important limitation to remember**: this "provider" is not a durable external system — `callPaymentProvider` is a `setTimeout` + `Math.random()` living inside the same Node process. If the process crashes before it resolves, there is no external system to later "ask what happened" — the true outcome is genuinely gone. This shaped the reconciliation worker's design (see below): it can't recover truth for these cases, only apply a conservative default policy.

### Order — the async pipeline (redesigned 2026-07-16/17)
`src/order/` — the actual core domain FluxBuy exists to exercise (concurrency, atomicity, idempotency under a flaky payment dependency).

**The architectural shape, stated once:** Redis is the live source of truth for everything on the hot path (stock, idempotency). Postgres is an **async projection** — it is never written synchronously for stock, and `Product.quantity` in Postgres lags reality by up to 60s by design. Any correctness check (tests, manual inspection) must read `stock:<productId>` from Redis, not `Product.quantity` from Postgres.

This replaced an earlier synchronous design (idempotency lock → DB pending-order guard → `tx.product.update` reservation → inline `chargeCard` → second transaction). That version topped out around **~70 concurrent buyers**; the current one has been load-tested at **900 concurrent winners with zero overselling**.

- **Design doc**: `docs/superpowers/specs/2026-06-15-drop-purchase-flow-design.md` — historical, describes the original naive-then-reinforce plan. Superseded by everything below.
- **Route**: `POST /order/` (`JwtGuard`), body validated via `OrderDto` (`productId`, `quantity` with `@Min(1)`, nested `cardDetails: CardDetailsDto` via `@ValidateNested()` + `@Type(() => CardDetailsDto)`, client-supplied `idempotencyKey: string`).

#### `OrderService.placeOrder` flow (request path — returns in ms, webhook-style)
1. **Idempotency-key lock** — `redis.set('order:lock:'+idempotencyKey, 1, 'EX', 2, 'NX')`, atomic acquire. If not acquired, another request with the *same* key is already in flight → `pollForRequest(key)`: polls every 500ms for up to 10 retries (~5s), returns the real cached result once available (`JSON.parse`d), or throws. Sentinel while in-progress is the literal `1` (poll checks `data !== '1'` — a mismatch here was a real bug once).
2. **Watchdog** — `setInterval` every 1s re-extends the lock's 2s TTL; cleared in a single `finally` covering success and every error path.
3. **One consolidated Postgres read** — `product.findUnique({ where: { id }, select: { price, dropTime, quantity, orders: { where: { userId, status: 'PENDING' }, take: 1 } } })`. Fetches the product *and* the user's existing pending order in one round-trip; Prisma resolves the relation filter as a join, so it's one connection checkout instead of two. **Gotcha**: `if (product.orders)` is always truthy — Prisma returns `[]`, not `null`. Must check `product.orders[0]`.
4. **Drop-time check** — `product.dropTime > new Date()` means *not yet dropped* → reject. (This comparison has been inverted three separate times in this project. Say the sentence out loud — "has it dropped" = "dropTime is in the past" — and match the operator to it.)
5. **Cold-key population** — single atomic `SET stock:<productId> <quantity> EX 120 NX`. Works because step 3 already gave *every* concurrent request its own copy of `quantity`, so there's no gap between "someone claims the population slot" and "the value exists" for others to poll. The old two-step sentinel-then-overwrite dance (and its `pollForQuantity` helper) is deleted.
6. **Atomic stock reservation** — `REDIS_STOCK_RESERVE_LUA`: reads current stock, and if `>= reserve_amount`, refreshes the key's TTL to 120s **and** `DECRBY`s, all in one atomic call. The TTL refresh means continuous purchase activity keeps the key alive indefinitely; it only lapses after a genuine lull. Returns `-1` on insufficient stock.
7. **On insufficient stock** — `notifyRequest.upsert` (restock waitlist, see below), then `BadRequestException`.
8. **Mark dirty + create order** — `redis.sadd('sync:products:stock', productId)`, then `order.create(...)` as `PENDING`. Wrapped in a `try/catch` that restores Redis stock on failure. **The scope of that try/catch is deliberate and was gotten wrong twice**: it must cover exactly "a real `Order` row does not exist yet" — start it before the drop-time check (the Lua reservation has already run by then) and end it right after `order.create`. Any wider and a failure *after* the row committed would restore stock a second time, since `cleanupWorker` will also reconcile that same order later — a genuine double-credit path.
9. **Enqueue payment + return** — write the order to the Redis idempotency key (`EX 10`), `paymentQueue.add('charge-card', ...)`, return the `PENDING` order immediately. **Postgres is touched exactly twice per winning request** (one read, one insert), and never for stock.

#### `PaymentWorker` — `src/order/workers/payment.worker.ts`
`@Processor('payment', { concurrency: 10 })`. Takes payment fully off the request path.
- **Claim first (2026-07-24).** Before charging, atomically `updateMany({ where: { id, status: 'PENDING' }, data: { status: 'PROCESSING' } })`. If `count === 0`, another actor (cleanupWorker) already handled this order — **return immediately, do not charge**. This is the line that closes the race: `chargeCard` only ever runs for the worker that won the claim.
- Then `chargeCard(...)`, then a **guarded finalize**: `updateMany({ where: { id, status: 'PROCESSING' }, data: { status } })`. The irreversible side effects — `redis.incrby(stockKey, quantity)` on `FAILED` and `notifyWaiters(productId)` — run **only if `count !== 0`** and **after** the DB write, deliberately *outside* any Postgres transaction (Redis doesn't roll back, so a rolled-back tx must never leave stock restored; a crash after commit under-restores, which is the conservative direction).
- Writes the final order — re-read via `findUnique`, so it reports the true state whether this worker or cleanup won — to the Redis idempotency key (`EX 10`).
- Owns `notifyWaiters()` (moved here 2026-07-16; now uses `this.prisma`, no longer a `tx` param) — finds `NotifyRequest` rows whose `quantity <= product.quantity`, bulk-enqueues `notify-email` jobs, deletes the rows.

#### `SyncWorker` — `src/order/workers/sync.worker.ts`
`@Processor('sync-queue')`, BullMQ repeatable job every 60s. This is what makes Postgres a projection instead of a source of truth.
- Drains the `sync:products:stock` dirty set and writes `Product.quantity = <current stock:<id> value>` back to Postgres.
- Uses an atomic **swap-to-working-set** pattern (`REDIS_CLONE_SET_LUA`: `SMEMBERS` + `SADD` into `temp:products:stock` + `DEL` original, one script) rather than "read the set, then remove what you processed." The latter has a real race: a new write can re-dirty an entry between your read and your removal, and you'd clear the flag for an update you never synced.
- **Crash recovery**: `process()` first reads any leftover `temp:products:stock` members from a previous aborted run, then does this cycle's swap, and syncs both — nothing is silently dropped.

#### `cleanupWorker` — `src/order/workers/cleanup.worker.ts`
`@Processor('order-cleanup')`, BullMQ repeatable job every 10s. The reconciliation safety net for orders whose `PaymentWorker` job never resolved (crash, dead worker, or a job stuck behind a long queue backlog).
- **Two-state scan (2026-07-24).** One `findMany` with an `OR`: orders `PENDING` with `createdAt` > 60s old (never picked up), **or** orders `PROCESSING` with `updatedAt` > 60s old (a worker claimed it then stalled/died mid-charge — `updatedAt` is the claim time). The `PROCESSING` branch is the crash-orphan sweep that the new `PENDING → PROCESSING` claim made necessary.
- **Policy — conservative default, not true recovery.** The mock provider has no durable memory (see Payment section), so per order: `Payment` row `PAID` → finalize `PAID`; anything else → finalize `FAILED` and restore stock.
- **Atomic claim via `updateManyAndReturn`** (Prisma 6.2+/7, Postgres `UPDATE ... RETURNING`). The FAILED transition is `updateManyAndReturn({ where: { id: { in: failedIds }, OR: [{ status: 'PENDING' }, { status: 'PROCESSING', updatedAt: { lt: cutoff } }] }, data: { status: 'FAILED' }, select: { id, quantity, productId } })`. Stock is restored (`+quantity`) **only for the rows it returns** — the ones it actually flipped — never from the scan. This is the counterpart to PaymentWorker's claim: if a worker grabbed an order into `PROCESSING` in the window between scan and update, the guard doesn't match it, it isn't returned, and its stock is left alone. The `updatedAt < cutoff` on the `PROCESSING` branch is load-bearing — it stops cleanup failing a *freshly*-claimed order out from under a live worker (fresh claim = recent `updatedAt`; dead orphan = old `updatedAt`). The `PAID` transition is a separate `updateMany` guarded on `status: 'PROCESSING'`.
- **Why `RETURNING` and not plain `updateMany`**: `updateMany` returns only a count, so you can't tell *which* rows you won — and restoring stock from the stale scan double-restores any order a worker rescued in the window. Raw `UPDATE ... RETURNING` was the first draft; `updateManyAndReturn` is the same thing through the query builder (no enum casts, no `ANY`-binding, `@updatedAt` still fires), Postgres-only.
- `REDIS_INCREMENT_LUA` (pipelined) checks `EXISTS` before `INCRBY` — restoring into an expired key would resurrect it with a wrong partial value, so an expired key means "skip; next cold-read repopulates from Postgres."

### ✅ FIXED + VERIFIED (2026-07-24): the PaymentWorker / cleanupWorker race
Previously both workers finalized orders with **unconditional** writes keyed only by `id`, so whichever ran second silently clobbered the first. Under sustained load (a payment job sitting unprocessed past cleanup's 60s threshold) this caused either a **double stock-restore** (cleanup fails+restores an order, then the worker processes the same job, charges for real, and restores again) or a **real oversell** (worker flips a cleanup-released order back to `PAID`).

**The fix — one idea:** the claim on an order lives in `Order.status`, arbitrated by an added `PROCESSING` state. Every actor claims-before-acting via a conditional write and checks whether it won (details in the PaymentWorker/cleanupWorker sections above). No second data store, no Redis set to keep in sync — lose Redis and stock counters rebuild from Postgres; the order state machine keeps running. This was chosen over a two-Redis-set (`order:pending` / `order:processing` with `SMOVE`) design because that adds a second source of truth that fails closed the instant Redis blinks, and needs the same crash-orphan sweep anyway.

**Verified** with `scripts/order-race-test.js` (400 buyers, 400 stock; queue starvation forces the collision — ~4 payments/sec drain means the queue tail ages past 60s while still queued). Result: **127 orders genuinely swept by cleanup while their payment job was still queued** (FAILED with no `Payment` row — the "race fingerprint", proving the window really opened), the payment worker declined all 127 on its `count 0` claim, and final accounting was exact: `redisStock(192) + paidUnits(208) = 400`, zero oversell, nothing left non-terminal.

**One path proven-by-reasoning, not by test:** the `PROCESSING`-collision (a worker stalls >60s mid-charge and cleanup sweeps it out from under it). The guards are symmetric for it, but the test couldn't trigger it because `chargeCard` is only 1-4s, so no worker ever aged to 60s in `PROCESSING`. Forcing it needs a deliberately slowed provider + a server restart.

**Required a DB migration that was initially missed** — see the recurring-mistakes note on `prisma generate` ≠ migrate. `PROCESSING` was added to the schema and the client regenerated (so it compiled and ran), but the Postgres enum wasn't altered; both workers threw `invalid input value for enum "orderStatus": "PROCESSING"` on *every* job until `20260724120000_add_processing_order_status` was applied via `migrate deploy`. The first race-test run caught this — a green typecheck did not.

### Restock waitlist — COMPLETE (2026-07-14)
Notify-and-race pattern. When a buyer hits insufficient stock, `placeOrder` upserts a `NotifyRequest` (`@@unique([userId, productId])`). When stock is later restored by a failed payment, `PaymentWorker.notifyWaiters()` emails everyone whose requested `quantity` now fits and deletes those rows. Deliberately a *race*, not a reservation — being notified doesn't hold stock.

### Testing tooling
- `scripts/cache-test.js` — cache stampede load test (200-concurrent burst, cold vs warm timing, throughput stats). Known gap: `clearDb()` doesn't flush Redis, only Postgres, so repeated runs can show misleadingly "already warm" results.
- `scripts/order-test.js` — order/stock-safety correctness test: clears DB, signs up N buyers, creates one contested-stock product, waits past its drop time, fires all buyers' `buy(1)` concurrently, verifies no overselling. Concurrency is a CLI arg (defaults to 50).
- `scripts/order-loadtest.js` — the high-concurrency version. `verify()` reads `stock:<productId>` **from Redis directly** (has its own `ioredis` client) as the real correctness check, since Postgres's `Product.quantity` is now only informational and lags up to 60s.
- `scripts/order-race-test.js` (2026-07-24) — **forces the PaymentWorker/cleanupWorker collision** rather than measuring throughput. Fires N winning orders (stock = buyers so all reserve), starving the payment queue so its tail ages past cleanup's 60s threshold while still queued. Polls until every order is terminal, then asserts `redisStock + paidUnits === initialStock`, zero oversell, nothing non-terminal. Prints a **"race fingerprint"**: FAILED orders with no `Payment` row were swept by cleanup mid-queue (proves the race actually fired) vs FAILED-by-provider. Needs ~300+ buyers and a few minutes — the 60s threshold can't be rushed without editing the worker. Verified the fix at 400 buyers (127 cleanup sweeps, exact accounting).
- `scripts/signup-flood.js` — signup throughput probe.
- **FK-safe `clearDb()` order**: `NotifyRequest → Payment → Order → Token → Product → User`. Both order scripts were once missing `notifyRequest.deleteMany()`, which silently blocked `Product` deletion once the waitlist feature started creating rows.
- All scripts need `AuthController`'s signup rate limit temporarily raised — signup is the seed step and they do many, fast. Currently moot while `RateLimitGuard` is short-circuited (see Rate Limiting).

## Prisma Schema

### User model
- `id`, `name`, `email` (unique), `pfp?`, `bio?`, `password?`, `googleId?`
- `emailVerified`: Boolean, default `false`

### Token model
- `id`, `tokenHash`, `expiresAt`, `type`, `userId` (FK to User)
- `type`: enum `REFRESH_TOKEN | RESET_TOKEN | VERIFICATION_TOKEN`

### Product model
- `id`, `name`, `imageUrl?`, `description?`, `price` (Int), `quantity` (Int), `dropTime` (DateTime)
- `userId` (FK to User), `orders Order[]`

### Order model
- `id`, `quantity` (Int), `totalAmount` (Int), `status` (enum `orderStatus`, default `PENDING`)
- `productId` (FK to Product), `userId` (FK to User), `payment Payment?`
- `orderStatus`: enum `PENDING | PROCESSING | PAID | FAILED` — `PROCESSING` added 2026-07-24 (migration `20260724120000_add_processing_order_status`); it is the "a worker owns this order and is charging" claim state that arbitrates the PaymentWorker/cleanupWorker race.

### Payment model (migration: `20260713072915_added_payment_model`)
- `id`, `idempotencyKey` (unique), `status` (enum `paymentStatus`, default `PENDING`), `amount` (Decimal), `orderId` (unique FK to Order)
- `paymentStatus`: enum `PENDING | PAID | FAILED`

### NotifyRequest model (restock waitlist)
- `id`, `quantity` (Int), `userId` (FK to User), `productId` (FK to Product)
- `@@unique([userId, productId])` — one outstanding waitlist entry per user per product, which is what makes `placeOrder`'s `upsert` work

## File Structure
```
src/
  auth/
    dto/*.dto.ts
    strategies/google.strategy.ts
    auth.controller.ts / auth.service.ts / auth.module.ts
  user/
    user.controller.ts / user.service.ts / user.module.ts
  product/
    dto/*.dto.ts
    product.controller.ts / product.service.ts / product.module.ts
  payment/
    payment.service.ts / payment.module.ts
  order/
    dto/order.dto.ts (OrderDto, CardDetailsDto)
    order.controller.ts / order.service.ts / order.module.ts
    workers/           <- all order-specific, deliberately NOT in common/workers/
      cleanup.worker.ts   (reconciliation, every 10s)
      payment.worker.ts   (charge + finalize, concurrency 10)
      sync.worker.ts      (Redis stock -> Postgres projection, every 60s)
  common/
    token/
      token.service.ts / token.module.ts   <- moved here from src/token/
    prisma/
      prisma.service.ts / prisma.module.ts (Global)
    redis/
      redis.module.ts (Global, provides 'REDIS_CLIENT')
    guards/
      jwt.guard.ts / google.guard.ts / rateLimit.guard.ts / guard.module.ts
    decorators/
      currentUser.decorator.ts / rate-limit.decorator.ts
    interceptors/
      response.interceptor.ts
    filters/
      globalExceptionFilter.ts / PrismaExceptionFilter.ts
    cache/
      cache.interceptor.ts
    email/
      email.service.ts / email.module.ts / templates/*.html
    workers/
      emailWorkers/
        email.processor.ts / email.module.ts
  main.ts
  app.module.ts
scripts/
  cache-test.js
  order-test.js
  order-loadtest.js
  order-race-test.js   <- forces the PaymentWorker/cleanupWorker collision
  signup-flood.js
Dockerfile / entrypoint.sh / docker-compose.yaml
```

## Deployment
Dockerized 2026-07-15: multi-stage `Dockerfile`, `entrypoint.sh` (waits for Redis + Postgres, runs `prisma migrate deploy`, then `exec`s the app), `docker-compose.yaml`. All connection config is env-driven with localhost fallbacks (`PG_HOST`, `PG_PORT`, `PG_USER`, `PG_PASSWORD`, `PG_DATABASE`, Redis likewise).

## Performance notes & the hardware confound
- **Load-test result**: 1000 buyers / 900 stock → **900 genuine concurrent winners, zero request failures, exact stock accounting** (verified against Redis). Avg latency ~6-7s at that scale.
- **That latency number is not trustworthy as an absolute.** The test machine is an Intel i7-7600U — **2 physical cores / 4 logical threads** — running Postgres, Redis, the Node app, *and* the autocannon client all on those same 4 threads.
- **More Prisma connections is not always faster here.** Measured at 500-concurrency/450-stock: pool `30` → 3004ms avg, pool `60` → **4302ms** (worse), pool `10` → **2816ms** (best). Past a point, extra connections just add OS context-switching with no real cores to run on. Landed on `max: 10` in `prisma.service.ts`, which roughly matches the `(2 × cores) + spindles` heuristic for this box (≈5-9).
- **To get trustworthy absolute numbers**, the load generator and the server need to be on separate, non-shared hardware. Cheapest path discussed (not yet done): a short-lived cloud VM using the existing Dockerfile/compose, with autocannon still run from the laptop against its public IP.

## Next Session Plan

1. **PaymentWorker / cleanupWorker race — DONE + VERIFIED (2026-07-24).** See the ✅ section under Order. Was the only known correctness gap; the primary (PENDING) collision is verified. *Optional follow-up:* force the `PROCESSING`-collision path (worker stalls >60s mid-charge) with a deliberately slowed `chargeCard` + server restart — currently proven-by-reasoning only.
2. **General cleanup/wrap-up pass on `order.service.ts`** — scope not yet defined.
3. **Pick a new "build to learn" primitive**, mirroring how the cache interceptor and rate limiter were each chosen as focused exercises. Floated, deliberately deferred as its own design pass: replacing BullMQ with a hand-built Redis-list worker queue (crash-safe delivery needs `BRPOPLPUSH`/`LMOVE` into a processing list, not naive `BLPOP`).
4. **Small cleanups** (low priority, opportunistic):
   - Dead `Prisma` import in `payment.worker.ts` (left over after `notifyWaiters` dropped its `tx` param)
   - `cvc: number` on `CardDetailsDto` loses leading zeros — should be `string`
   - `cleanupWorker` class name is lowercase, inconsistent with the codebase's `PascalCase`
   - `'Order creatin failed: '` typo in `order.service.ts`
   - Re-enable `RateLimitGuard`'s real `canActivate` once load testing is done
   - Uninstall unused `@nestjs/cache-manager` / `cache-manager-redis-yet` packages
   - `scripts/cache-test.js`'s `clearDb()` doesn't flush Redis
   - `getSingpeProduct` method name typo in `product.controller.ts`
   - Dead `Redirect` import in `auth.service.ts`
   - `RedisModule`'s `new Redis()` takes no config — not env-wired like Prisma is
5. **Longer-term, explicitly-accepted gaps** (not blockers): single-Redis-instance locking everywhere with no Redlock-style quorum; no automated test suite; no observability/alerting if a worker silently starts failing; the mock payment provider's fundamental non-durability (by design); no cache invalidation-on-write (TTL-only).

## Key Decisions & Notes
- Verification/reset tokens: raw `randomBytes(32)` stored as SHA-256 hash in DB (not JWT)
- Transaction ownership pattern: whichever service owns the `prisma.$transaction` call passes `tx: Prisma.TransactionClient` down to helpers/other services — used by `AuthService`→`TokenService`/`UserService`, and by `OrderService`'s `orderProduct()` helper
- bcrypt cost 12 ≈ 300-400ms, libuv thread pool = 4 by default → ~10 signups/sec throughput ceiling on one server
- Query param DTOs: use `@Query() data: Dto` (no field name), global ValidationPipe handles it
- `forgotPassword` silently returns success even when email not found — security best practice to not leak user existence
- `ScheduleModule.forRoot()` registered in AppModule — enables `@Cron`/`@Interval`/`@Timeout` on any provider app-wide, no per-module import needed. `@Interval`/`@Cron` decorator arguments are evaluated at class-definition time (no `this`/DI available) — use `process.env` directly, not `ConfigService`
- Refresh tokens chosen over httpOnly cookies for multi-client support (Android etc.) — rotation + reuse detection mitigates the resulting XSS exposure (standard OAuth2 public-client pattern)
- **Google OAuth callback redirect pattern**: global `ResponseInterceptor` wraps every return value in `{ success, data }`, breaking raw redirects — solution is `@Res() res: Response` to bypass the interceptor entirely, service returns a plain URL string, controller calls `res.redirect(url)`
- **One-time-code token handoff**: callback generates `randomUUID()`, stores tokens in Redis as `tokens-uid-<uid>` (`EX 60`), redirects to `FRONTEND_URL/auth/google/:uid`; frontend calls `GET /auth/tokens/:uid` which does get+del (one-time use)
- **Argon2id over bcrypt**: for memory-hardness vs GPU cracking, NOT throughput (same libuv-threadpool ceiling). `argon2.verify(hash, plain)` — hash argument first (opposite of bcrypt)
- **Distributed lock fundamentals** (learned building the cache interceptor, reused for the rate limiter and order idempotency lock):
  - *Acquire* must be one atomic command — `SET key <val> NX EX <ttl>`. Two separate "check" + "set" calls recreates a check-then-act race.
  - *Release*, when ownership matters, must be atomic + ownership-checked (Lua GET+compare+DEL) — a blind `DEL` can delete a different process's lock. (The rate limiter and order lock don't need this specifically since they don't have a "release," only expiry + overwrite-with-final-result.)
  - *Renewal* ("watchdog"): periodic re-extend of a short TTL, must be cleared on **every** exit path via a single `finally` — clearing only in `catch` leaks on success; clearing only inline in each success/error branch is easy to miss a path (both mistakes were made and fixed this session, in the order lock).
  - *Waiters* need backoff with jitter — synchronized retries recreate the stampede.
  - Known theoretical gap (Kleppmann's Redlock critique): a renewal tick delayed past the TTL (GC pause, blocked event loop) can silently lose the lock mid-work. A longer TTL + more frequent renewal reduces the odds but doesn't eliminate it — true elimination needs multi-node quorum or fencing tokens. Accepted as a documented, known limitation everywhere it appears in this project (cache lock, rate limiter, order idempotency lock) — not something being solved for a single-Redis-instance learning project.
- **`@nestjs/throttler` was fully removed and rebuilt from scratch as `RateLimitGuard`** — see the Rate Limiting section for the full build/bug history. Key transferable lesson: **Nest global guards always execute before controller/route-level `@UseGuards`, regardless of registration order elsewhere** — any global guard needing request-scoped context that another guard would normally set up (like `req.user` from `JwtGuard`) must establish that context itself, not depend on ordering.
- **`SetMetadata` + `Reflector.getAllAndOverride([handler, class])`** is the standard Nest pattern for a per-route-overridable global guard config — `SetMetadata` just tags reflection metadata (must be `return`ed from any wrapper decorator), `getAllAndOverride` checks the handler first then falls back to the class, giving method-level decorators precedence over class-level ones.
- **`forEach` cannot be awaited, ever, async callback or not** — it always discards whatever the callback returns. This bug was hit twice this session (rate limiter batch work, and again in the reconciliation worker) in slightly different disguises (`forEach` without `return`, then `Promise.all(.map(...))` without `return` inside the mapped callback). The fix is always the same: the mapped/iterated callback must `return` (or itself be `await`ed in a real `for...of` loop) the promise for anything upstream to actually wait on it.
- **BullMQ repeatable jobs**: `queue.add(name, data, { repeat: { every: ms } })` called once (e.g. in `onModuleInit`) schedules a recurring job — BullMQ de-dupes by config so it's safe to call on every app boot. Registering the queue (`BullModule.registerQueue`) is separate from registering the processor class as a Nest provider — both are required, and forgetting the processor in a module's `providers` array leaves the whole job silently dead (hit and fixed this session).
- **A mock payment provider that lives inside your own process is not equivalent to a real external payment gateway for recovery purposes** — a real gateway remembers a charge's outcome independently of your server's lifetime and can be queried later by idempotency key; an in-process `setTimeout`-based mock has no memory beyond the process that's running it. A crash before it resolves means the "true" outcome is unrecoverable, not just temporarily unknown — reconciliation logic against such a mock can only apply a policy (e.g. "assume failed"), not recover truth.
- **Module wiring mistake (module in `providers` instead of `imports`, or a provider never added to `providers` at all) recurred multiple times this session** across different features (`OrderModule`↔`PaymentModule` early on, `rateLimitGuard` casing typo in `GuardModule`'s `providers`/`exports`, `cleanupWorker` initially missing from `OrderModule.providers` entirely) — worth deliberately double-checking this specific thing (is the class actually in a `providers` array somewhere it can be constructed, and are its own dependencies resolvable from that module's `imports`) any time a new guard/worker/service is wired up.
- **NestJS `CacheInterceptor` (`@nestjs/cache-manager`)'s default `trackBy()`** uses the full path+query string as the cache key, GET-only, expiry-only eviction — no stampede protection, no invalidation. This was the motivation for building the custom `CacheInterceptor`.
- **ioredis's `.set()` takes positional Redis-command-style args**, not an options object — `redis.set(key, value, 'EX', seconds, 'NX')`.
- **Redis Lua scripting via `EVAL`**: `KEYS[]`/`ARGV[]` split lets Redis Cluster route by key upfront; `numkeys` tells `EVAL` how many following args are keys before the rest fall into `ARGV`.
- **Prisma 7 with `@prisma/adapter-pg` requires `new PrismaClient({ adapter })`** — no `url` in `schema.prisma`, connects via driver adapter instead.

## Recurring mistake classes — check these by reflex
These have each bitten **three or more times** in this project, in different disguises each time. They are listed as reflexes, not history.

- **A new `@Processor` class must be in a module's `providers` array.** Registering the queue with `BullModule.registerQueue` is a *separate* thing and is not enough. Forgetting it makes the worker silently dead code — no error, no log, the queue just fills. Hit **three times**: `cleanupWorker`, then `PaymentWorker` and `SyncWorker` both at once. Any time you add a `@Processor`, grep for the class name in a `providers:` array before doing anything else.
- **`forEach` can never be awaited**, async callback or not — it discards return values unconditionally. But the sneakier variant is `Promise.all(xs.map(...))` where the mapped callback doesn't `return` the promise, or a `.map()` that isn't wrapped in `Promise.all` at all — same bug, different disguise. Hit **four times** (rate limiter batch, `cleanupWorker` reconciliation, then `syncProducts` twice in one sitting). Symptom: cleanup/`del` runs before the real work finishes.
- **`dropTime` comparison direction.** Inverted **three times**. The fix is verbal, not mnemonic: say *"has it dropped?" = "is dropTime in the past?"*, then write the operator to match that sentence. Never type it from memory.
- **Module wiring generally** — module in `providers` instead of `imports`, a casing typo in a `providers`/`exports` list, a provider whose own deps aren't resolvable from that module's `imports`. Recurred across `OrderModule`↔`PaymentModule`, `rateLimitGuard` in `GuardModule`, and the workers above.
- **Lua is not JavaScript.** `else` not `els`, `{}` not `[]` for an empty table, `#t` for length. A syntax error makes `redis.eval` throw on *every* call — and if the caller wraps it in a try/catch that only logs, the worker looks like it's running fine while doing absolutely nothing. Both of these happened in `SyncWorker`.
- **Scope a compensating `catch` to exactly the window where the thing it compensates for hasn't been durably recorded yet.** Too wide → double-compensation once a reconciliation worker also handles the same record (real double-credit). Too narrow → a path that already consumed the resource exits without releasing it (real leak). Got this wrong in both directions, consecutively, on `placeOrder`'s stock restore.
- **Prisma relation selects return `[]`, not `null`**, when nothing matches — so `if (result.relation)` is *always* truthy. Check `[0]` or `.length`.
- **`update` vs `updateMany` on a no-match**: `update` throws `P2025`; `updateMany` silently returns `{ count: 0 }`. This distinction is load-bearing for any conditional "only act if still in expected state" write. When you need the *rows* you claimed (not just the count) — e.g. to restore stock for exactly what you flipped — use `updateManyAndReturn` (Prisma 6.2+/7, Postgres `UPDATE ... RETURNING`), not `updateMany`.
- **`prisma generate` ≠ `prisma migrate`.** Editing `schema.prisma` and regenerating the client updates the *types* — so `tsc` passes and the app runs the new code — but does **nothing** to the database. A new enum value / column / table isn't there until a migration is applied. Symptom when missed: runtime `invalid input value for enum ...` / `column does not exist` on the first query that uses it, while everything compiled green. Hit 2026-07-24 with the `PROCESSING` enum value — both order workers threw on every job until `migrate deploy` ran. Reflex: added a value/field to the schema? create *and apply* the migration before testing, and remember a green typecheck says nothing about DB state.
- **A typecheck is not a test.** `tsc --noEmit` proved `updateManyAndReturn` and the enum types resolved, and it was still 100% broken at runtime (missing migration). Compiling and behaving are different claims; only running it against real infra settles the second.
