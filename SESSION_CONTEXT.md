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
- **Known unfixed bug**: `GlobalExceptionFilter` assumes `exception.getResponse()` is always `{ message: string }`. This breaks for exceptions whose response body is a raw string (e.g. Nest's old `ThrottlerException`, before it was removed) or an object with a different shape (e.g. the custom `ValidationPipe` exceptionFactory's `{ success, errors }`). In both cases `data.message` is `undefined`, and `JSON.stringify` silently drops the key entirely — client sees `{"success":false}` with zero information about what went wrong. Not yet fixed; worth doing since it was actively confusing during rate-limiter debugging this session.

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

### Order — COMPLETE, this session's main build
`src/order/` — the actual core domain FluxBuy exists to exercise (concurrency, atomicity, idempotency under a flaky payment dependency).

- **Design doc**: `docs/superpowers/specs/2026-06-15-drop-purchase-flow-design.md` originally scoped a deliberately naive first pass (non-atomic check-then-decrement, meant to be stress-tested into overselling, then fixed in a separate "reinforce" pass). What actually got built skipped straight to the reinforce-level atomic fix and the `Payment` table the doc had explicitly deferred — the one genuinely-still-open item from the doc (client↔backend idempotency, i.e. double-click/retry creating two separate orders) is what most of this session's work addressed.
- **Route**: `POST /order/` (`JwtGuard`), body validated via `OrderDto` (`productId`, `quantity` with `@Min(1)`, nested `cardDetails: CardDetailsDto` via `@ValidateNested()` + `@Type(() => CardDetailsDto)`, client-supplied `idempotencyKey: string`).
- **`OrderService.placeOrder` flow**, in order:
  1. **Idempotency-key lock** — `redis.set('order:lock:'+idempotencyKey, 1, 'EX', 2, 'NX')`, atomic acquire. If not acquired, another request with the *same* key is already in flight → `pollForRequest(key)`: polls every 500ms for up to 10 retries (~5s), returns the real cached result once available (`JSON.parse`d), or throws after exhausting retries. Sentinel value while in-progress is the literal `1` (poll checks `data !== '1'`, not a string like `'pending'` — this mismatch was an actual bug hit and fixed mid-session).
  2. **Watchdog**: `setInterval` every 1s re-extends the lock's 2s TTL while work is ongoing; cleared in a single `finally` block covering both success and every error exit path (an earlier draft only cleared it in `catch`, silently leaking the interval on every successful order — the fix was moving cleanup into `finally`, not duplicating it in both branches).
  3. **DB-level pending-order guard** — `prisma.order.findFirst({ where: { userId, productId, status: 'PENDING' } })`, checked *after* the Redis lock resolves (deliberately — checking this first would incorrectly reject a genuine same-key retry that the lock should have handled via poll-and-return instead). Catches a different case than the lock: a *new* `idempotencyKey` submitted while a *previous, unrelated* attempt for the same product is still unresolved (crashed, or just slow). Non-atomic check-then-act, but accepted as low-stakes since the atomic stock decrement underneath still prevents real overselling regardless. On hit, writes the existing order to the Redis key before returning (so a same-key retry of *this specific* request gets the fast cached path too).
  4. **Atomic stock reservation** (`orderProduct()` helper, module-level function in `order.service.ts`) — one conditional `tx.product.update` with `where: { id, quantity: { gte: quantity }, dropTime: { lt: new Date() } }` folds existence + stock + drop-time-passed into a single atomic check. On `P2025` (zero rows matched), re-fetches by `id` alone to disambiguate: missing → `NotFoundException`; `dropTime > now` → `BadRequestException` ("hasn't dropped yet"); otherwise → `BadRequestException` ("insufficient quantity"). **Gotcha hit twice this session**: the `dropTime` comparison direction is easy to get backwards (correct is `>` for "still in the future" = not dropped yet) — got inverted once in an early pre-check, fixed, then reintroduced in this disambiguation logic during a refactor, caught and fixed again.
  5. **Payment call** — `paymentService.chargeCard(...)`, outside any transaction (so a slow/flaky payment call doesn't hold DB locks).
  6. **Second transaction** — restores stock (`increment`) if `status === 'FAILED'`, then finalizes `order.status` to whatever `chargeCard` returned, unconditionally (an earlier draft only updated status inside the `FAILED` branch, silently leaving successful orders stuck at `PENDING` forever — fixed).
  7. Final result written to the Redis key (`EX 10`) so late-arriving retries/polls get the real outcome instead of nothing.
- **Verified under real concurrent load**: `scripts/order-test.js` (50 buyers racing 20 units) — exactly 20 reservations succeeded, 30 correctly rejected with "insufficient quantity", and `initialStock - PAID - PENDING == finalStock` held exactly after failed payments restored their share. No overselling, no stock drift.

### Order Reconciliation Worker — COMPLETE
`src/order/cleanupWorker.ts` (kept in `order/`, not `common/workers/`, since this logic is permanently order-specific — see folder reorg note above). Addresses the "payment limbo" gap the original design doc named and deferred: a server crash between transaction 1 (stock reserved, order `PENDING`) and transaction 2 leaves a stuck order with no in-process owner left to finish it.

- **BullMQ repeatable job**: `@Processor('order-cleanup')` extends `WorkerHost`; `onModuleInit()` calls `cleanupQueue.add('cleanup-job', {}, { repeat: { every: 10_000 } })` once at startup (BullMQ de-dupes repeatable jobs by config, safe to call every boot). Queue registered via `BullModule.registerQueue({ name: 'order-cleanup' })` in `OrderModule`; the worker class itself must *also* be listed in `OrderModule`'s `providers` — registering the queue alone doesn't register the processor (this was missed once, silently making the whole job dead code).
- **Policy — conservative default, not true recovery**: since the mock payment provider has no durable memory beyond its own process (see Payment section), the worker can't "ask what really happened" for a payment that never resolved. Instead: `findMany` orders `PENDING` for longer than 60s (comfortably past the payment provider's max possible delay), and for each, check the `Payment` row's status — if `PAID`, finalize the order as `PAID` (handles: payment actually succeeded, crash happened before the second transaction could record it); otherwise (payment `FAILED`, still `PENDING`, or no `Payment` row exists at all), finalize as `FAILED` and restore stock. Also opportunistically flips the `Payment` row to `FAILED` via `updateMany` (safe no-op if no row exists) for debugging consistency, though nothing else currently reads that field for a finalized order.
- **Concurrency handling for the batch itself**: `Promise.all(orders.map(async (order) => { try { return await this.prisma.$transaction(...) } catch (e) { console.error(e) } }))`. Two distinct bugs were hit getting here, both real lessons: (1) `orders.forEach(...)` with an un-returned `$transaction(...)` call inside — `forEach` discards callback return values entirely regardless of `async`, so nothing was ever actually awaited, and any rejection became an unhandled promise rejection risking a process crash; (2) switching to `Promise.all(orders.map(...))` without `return`ing the transaction call inside the callback has the *identical* bug in a different disguise — `Promise.all` needs the callback to actually hand back a promise. The final fix: `return await` *inside* the `try` so the `catch` genuinely wraps the real async work (per-order errors get caught and logged instead of crashing the batch or escaping as unhandled rejections), while `Promise.all` never short-circuits because each mapped promise always resolves regardless of its own internal outcome.

### Testing tooling
- `scripts/cache-test.js` — cache stampede load test (200-concurrent burst, cold vs warm timing, throughput stats). Known gap: `clearDb()` doesn't flush Redis, only Postgres, so repeated runs can show misleadingly "already warm" results.
- `scripts/order-test.js` — order/stock-safety load test: clears DB (`Payment → Order → Token → Product → User`, FK-safe order), signs up N buyers, creates one contested-stock product, waits past its drop time, fires all buyers' `buy(1)` concurrently, then verifies via direct DB read that `initialStock - PAID - PENDING == finalStock` and stock never went negative. Concurrency is a CLI arg (defaults to 50).
- Both scripts required temporarily bumping `AuthController`'s signup rate limit (was `@Throttle`, now `@RateLimit`) during the run, then reverting it back afterward — a recurring gotcha since signup is the seed step for both scripts and both scripts do many signups quickly.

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
- `orderStatus`: enum `PENDING | PAID | FAILED`

### Payment model (added this session, migration: `20260713072915_added_payment_model`)
- `id`, `idempotencyKey` (unique), `status` (enum `paymentStatus`, default `PENDING`), `amount` (Decimal), `orderId` (unique FK to Order)
- `paymentStatus`: enum `PENDING | PAID | FAILED`

## File Structure
```
src/
  auth/
    dto/*.dto.ts
    strategies/google.strategy.ts
    auth.controller.ts / auth.service.ts / auth.module.ts
  user/
    user.controller.ts / user.service.ts / user.module.ts
  token/
    token.service.ts / token.module.ts
  product/
    dto/*.dto.ts
    product.controller.ts / product.service.ts / product.module.ts
  payment/
    payment.service.ts / payment.module.ts
  order/
    dto/order.dto.ts (OrderDto, CardDetailsDto)
    order.controller.ts / order.service.ts / order.module.ts
    cleanupWorker.ts   <- reconciliation worker, kept here (order-specific, not common/)
  common/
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
```

## Next Session Plan
Order module + reconciliation worker are done and verified. Options for next session, roughly in likely priority order:

1. **`GlobalExceptionFilter`'s message-swallowing bug** — fix the `data.message` assumption to handle a raw-string response body and the custom `ValidationPipe` `{ success, errors }` shape, so error responses stop silently losing their content. Found during rate-limiter debugging, not yet fixed.
2. **Pick a new "build to learn" primitive**, mirroring how the cache interceptor and rate limiter were each chosen as focused learning exercises. Floated but not yet started: replacing BullMQ with a hand-built Redis-list (`RPUSH`/`BLPOP`) worker queue — flagged as a legitimately interesting distributed-systems exercise (crash-safe delivery needs `BRPOPLPUSH`/`LMOVE` into a processing list, not naive `BLPOP`) but deliberately deferred as its own separate design pass, not bundled into the order work.
3. **Small cleanups accumulated this session** (low priority, pick up opportunistically):
   - `cvc: number` on `CardDetailsDto` loses leading zeros — consider `string` instead
   - `RateLimitGuard` import left unused in `auth.controller.ts` after redundant `@UseGuards` calls were removed
   - `cleanupWorker` class name is lowercase (`cleanupWorker`), inconsistent with the rest of the codebase's `PascalCase` convention
   - Uninstall unused `@nestjs/cache-manager` / `cache-manager-redis-yet` packages
   - `scripts/cache-test.js`'s `clearDb()` doesn't flush Redis
   - `getSingpeProduct` method name typo in `product.controller.ts` (cosmetic)
   - Dead `Redirect` import in `auth.service.ts`
4. **Longer-term, explicitly-accepted gaps** (not blockers, revisit only if the project's goals shift): single-Redis-instance locking everywhere (idempotency lock, cache lock, rate limiter) with no Redlock-style quorum; no automated test suite; no observability/alerting if the reconciliation worker itself silently starts failing; the mock payment provider's fundamental non-durability (no real "ask what happened" is possible, by design).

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
