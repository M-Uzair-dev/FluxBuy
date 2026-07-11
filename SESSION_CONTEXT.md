# FluxBuy Backend — Session Context

## Project
NestJS + Prisma (PostgreSQL) backend called FluxBuy. Learning project — teacher/reviewer role only, no writing code for the user.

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
- Global rate limiting via `@nestjs/throttler`: `ThrottlerGuard` registered as `APP_GUARD` in `AppModule` (after `JwtGuard`), default 100/min app-wide, `AuthController` overridden to 5/min, `/verifyEmail` stricter at 1/min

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
- `TokenService.verifyJwt(token)` — verifies JWT, used by JwtGuard
- `TokenService.generateVerificationToken(userId)` — deletes old VERIFICATION_TOKENs, generates randomBytes(32), stores SHA-256 hash in DB, returns raw token
- `TokenService.verifyVerificationToken(token, tx)` — hashes token, looks up by hash + type, checks expiry, deletes record, returns userId
- `TokenService.generateResetToken(userId)` — same pattern as verification token but type RESET_TOKEN, TTL from `PASSWORD_RESET_TOKEN_TTL_SECONDS`
- `TokenService.verifyResetToken(token, tx)` — same pattern as verifyVerificationToken but for RESET_TOKEN
- `TokenService.rotateTokens(refreshToken)` — verifies JWT, looks up hash + `type: REFRESH_TOKEN`; if not found, calls `deleteAllRefreshTokens(decoded.sub)` (reuse detection — wipes all refresh tokens for that user) and throws; if expired, throws; otherwise deletes the old token + generates new tokens atomically in `prisma.$transaction`
- `TokenService.deleteAllRefreshTokens(userId)` — `deleteMany` where `type: REFRESH_TOKEN`
- `TokenService.cleanTokens()` — `@Interval(TOKEN_CLEANUP_CRON_INTERVAL_MS || 600000)`, deletes all `Token` rows (any type) where `expiresAt < now`
- `generateTokens(id, tx = this.prisma)` — now accepts optional `tx: Prisma.TransactionClient` so rotation can create the new refresh token in the same transaction as the old one's deletion
- Access token payload: `{ sub: id, type: 'access' }`
- Refresh token is hashed with SHA-256 before storing in DB
- All token methods that mutate accept `tx: Prisma.TransactionClient` — transaction owned by AuthService (or self-managed for `rotateTokens`)

### User
- `UserService`: `getUserFromEmail`, `getUserFromEmailWithPassword`, `getUserFromId`, `createLocalUser`, `verifyUserEmail`, `updateUserPassword`, `getUserFromGoogleId`, `updateUsersGoogleId`, `createGoogleUser`
- All read queries omit password except `getUserFromEmailWithPassword`
- `verifyUserEmail(userId, tx)` — updates emailVerified: true, returns { id, emailVerified }
- `updateUserPassword(userId, hashedNewPassword, tx)` — updates password, omits password from return
- `getUserFromGoogleId(googleId)` / `updateUsersGoogleId(userId, googleId)` / `createGoogleUser(name, email, googleId)` — Google OAuth helpers, all omit password; `updateUsersGoogleId` also sets `emailVerified: true`; `createGoogleUser` sets `emailVerified: true` (loginType left at schema default `LOCAL` — known minor inconsistency, not yet fixed)
- `GET /user/me` — protected route, returns current user

### Guards
- `JwtGuard` — verifies bearer token, calls `tokenService.verifyJwt`, checks `payload.type === 'access'`, sets `req.user = { id: payload.sub }`
- Lives in `src/guards/jwt.guard.ts`
- `GuardModule` — imports `TokenModule`, re-exports `TokenModule`, provides + exports `JwtGuard`
- Any module that needs `JwtGuard` imports `GuardModule`
- `GoogleAuthGuard` (`src/guards/google.guard.ts`) — `extends AuthGuard('google')`, used on `/auth/google` and `/auth/google/callback`
- `ThrottlerGuard` — registered globally via `APP_GUARD` in `AppModule` (after `JwtGuard`'s `APP_GUARD` entry)

### Decorators
- `CurrentUserId` param decorator — reads `req.user.id` from request

### Interceptors
- `ResponseInterceptor` (global) — wraps all success responses: `{ success: true, data: <response> }`

### Filters
- `GlobalExceptionFilter` (global) — catches all exceptions, returns `{ success: false, error: message }`
- `PrismaExceptionFilter` (global) — catches `PrismaClientKnownRequestError`, maps Prisma codes to HTTP responses
- Registered BEFORE GlobalExceptionFilter so it takes priority
- Codes handled: P2025 (404), P2002 (409), P2003 (400), P2000 (400)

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

### DTOs
- `LoginDto`, `SignupDto` — body
- `VerifyEmailDto` — query (`@IsString`, `@IsNotEmpty`)
- `ForgotPasswordDto` — body (`@IsEmail`)
- `ResetPasswordDto` — body (`@IsString`, `@MinLength(6)`)
- `ResetPasswordQueryDto` — query (`@IsString`, `@IsNotEmpty`)
- `RefreshDto` — body (`@IsString`, `@IsNotEmpty`) — `refreshToken`
- `getTokensDto` — param (`uid`), used by `GET /auth/tokens/:uid`

### Redis
- `RedisModule` — global, custom provider with token `'REDIS_CLIENT'`, exposes raw `ioredis` instance
- Inject with `@Inject('REDIS_CLIENT') private readonly redis: Redis`
- `CacheModule` also registered globally (cache-manager-redis-yet) for simple key-value caching
- Both connect to `localhost:6379`

### Email / BullMQ
- `EmailModule` (`src/email/`) — `EmailService` with `sendEmail`, `sendVerificationEmail`, `sendResetEmail`
- `sendVerificationEmail(token, email, name)` — reads HTML template, replaces `{{verificationUrl}}` and `{{name}}`, sends via nodemailer
- `sendResetEmail(name, email, token)` — reads HTML template, replaces `{{resetUrl}}` and `{{name}}`, sends via nodemailer
- Templates at `src/email/templates/` — `verify-email.html`, `reset-password.html`
- `nest-cli.json` assets: `{ "include": "email/templates/**/*", "outDir": "dist/src/email" }`
- SMTP config via env: `MAIL_HOST`, `MAIL_PORT`, `MAIL_USER`, `MAIL_PASS`, `MAIL_FROM`
- `FRONTEND_URL` env var used to build links
- Workers at `src/workers/emailWorkers/` — `email.processor.ts` + `email.module.ts`
- `EmailProcessor` handles `send-verification` and `send-reset` job names, concurrency 10
- `BullModule.forRoot` in AppModule with Redis connection
- Bull Board UI at `/queues` — registered via `@bull-board/nestjs` + `@bull-board/express`

### Product & Payment — domain phase, in progress
- Design doc: `docs/superpowers/specs/2026-06-15-drop-purchase-flow-design.md` — Product/Order entities, idempotency (two layers), naive buy-flow (Tx1 reserve stock + create order -> await payment outside any transaction -> Tx2 finalize), "payment limbo"/timeout reconciliation concept (deferred — needs Redis-backed retry/idempotency cache)
- `PaymentService` (`src/payment/payment.service.ts`) — mock payment, `chargeCard(cardNumber, cvc, expireDate, idempotencyKey)`, 20% random failure rate + auto-fail on expired card, 1-4s delay applied to both success and failure, returns `boolean`
- `PaymentModule` — fixed, `providers`/`exports` correctly list `PaymentService` now (was previously listing `PaymentModule` itself, a bug)
- `ProductService` (`src/product/product.service.ts`):
  - `addProduct` — validates `dropTime` must be in the future (`BadRequestException` otherwise)
  - `getProducts` — cursor-based pagination (`take: pageSize+1`, pop last item to compute `hasNextPage`/`nextCursor`), `orderBy: createdAt desc`, includes `user: { name, pfp }`
  - `getProductById` — includes `user: { name, pfp }`
  - `editProduct` — ownership check (`ForbiddenException` if not owner), only `name`/`description`/`imageUrl` updatable
- Routes (`src/product/product.controller.ts`): `POST /product/new` (JwtGuard), `GET /product/` (public, paginated via `GetProductsDto`, `@UseInterceptors(CacheInterceptor)` — custom one now, see below), `GET /product/:id` (public, same custom `CacheInterceptor`), `PATCH /product/:id` (JwtGuard, `EditProductDto`)
- DTOs reviewed/fixed: `CreateProductDto` (`@Type(() => Date)` + `@IsDate()` on `dropTime`), `GetProductsDto` (`@Type(() => Number)` + `@IsNumber()` on `limit`), `EditProductDto` (`@IsUrl()` on `imageUrl`, `@IsNotEmpty()` on `name`)
- **Product immutability rule** (agreed): `price`, `quantity`, `dropTime` are frozen forever at creation — never editable. `name`/`description`/`imageUrl` are always editable, drop status irrelevant. `GET /product/` lists ALL products regardless of drop status; frontend shows a countdown timer for not-yet-dropped products.

### Custom Cache Interceptor — COMPLETE, built and verified this session
`src/cache/cache.interceptor.ts` — Redis-backed, replaces `@nestjs/cache-manager`'s `CacheInterceptor` on `GET /product/` and `GET /product/:id`. The old `CacheModule` registration was removed from `app.module.ts`; `@nestjs/cache-manager`/`cache-manager-redis-yet` packages are now unused in the codebase but still in `package.json` (not yet uninstalled).

- **Cache key**: `<ControllerClass.name>:<req.path>:<route-param-value>` + `|key:value` for each sorted query param. Built from `context.getClass().name` (not the raw class object — that was a bug, fixed) and `Object.values(req.params)` (not `Object.keys` — also a bug, fixed, since `Object.keys` returns param *names* like `"id"`, not the actual value, which collapsed every `/product/:id` onto one shared key).
- **Cold-miss path** (no cache entry at all): atomic `SET 'lock'+cacheKey <uuid> NX EX 4` to acquire; on success, a watchdog `setInterval` (every 250ms) renews the lock via an ownership-checked Lua script (`extendLua`) so a short TTL survives slow-but-alive work without expiring mid-regeneration; `next.handle()` is piped through `timeout(10000)` so a genuinely hung call still eventually errors out; `tap({ next, error })` handles both outcomes — writes `{ staleAt, data }` to Redis with `EX <hard-ttl-seconds>` and releases the lock via an ownership-checked atomic Lua script (`deletionLua`, GET+compare+DEL as one op) either way. Waiters who don't get the lock retry with exponential backoff + jitter (100ms base, ×2 factor, 6 retries, 0-100ms jitter), re-checking the cache each attempt; if all retries exhaust, they fail open and call `next.handle()` themselves.
- **Stale-while-revalidate path** (entry exists but past `staleAt`): returns the stale value to the caller immediately (nobody waits), and separately tries to acquire a distinct `'stale-lock'+cacheKey`. Whoever wins it triggers `next.handle()` via `.subscribe()` (not `return`ed — Observables are lazy/cold, so `.subscribe()` is what actually starts it running in the background) with the same watchdog/timeout/atomic-release pattern as the cold-miss path, writing the refreshed value and releasing `'stale-lock'` when done. Losers just serve the stale copy they already have — no lock, no wait, since they already have something valid to return.
- **Resilience**: entire gating section (cache lookup, both lock acquisitions, retry loop) wrapped in try/catch — falls back to `next.handle()` directly if Redis itself is unavailable rather than 500ing every cached route. Both `tap` write-paths independently wrapped in try/catch too (write-side Redis failures are logged and swallowed, not propagated, since nothing is waiting on them).
- **Verified, not just inferred**: temporarily enabled Prisma query logging (`log: ['query']` in `PrismaService`) and ran a 200-concurrent-request burst against a product that had never been cached — the query log showed **exactly one** DB query for it, confirming the lock genuinely collapses a stampede into a single regeneration.
- **Known gaps, not yet built**:
  - No explicit invalidation-on-write yet — freshness relies entirely on `staleTTL` (10 min) / hard TTL (15 min). `moduleName` being the first segment of the cache key is deliberate prep for this: a future `SCAN MATCH <ControllerName>*` + bulk delete, triggered from `ProductService.editProduct`, would invalidate everything for that controller at once (over-invalidates individual products, but that's an accepted tradeoff — the lock/watchdog machinery already makes a burst of post-invalidation misses cheap).
  - Single-Redis-instance lock only (no Redlock-style multi-node quorum) — accepted, documented limitation for a learning project, not something being solved here.

### Testing tooling
- `scripts/cache-test.js` — clears the DB via Prisma directly (`deleteMany` in FK-safe order: Order → Token → Product → User), signs up a throwaway user, seeds 5 products, times cold-vs-warm hits on both list and single-product routes, and runs a `loadTest(label, path, concurrency)` helper that fires N concurrent requests and reports success/throttled(429)/error counts plus latency stats (min/median/p95/max/avg) and throughput. Concurrency is a CLI arg (`node --env-file=.env scripts/cache-test.js 500`, defaults to 200).
- **Known gap in the script**: `clearDb()` only wipes Postgres, not Redis — cached entries (especially the list endpoint, whose cache key has no query params and is therefore identical across every run) persist across repeated script executions. This produced a misleadingly flat "cold: 9ms, warm: 8ms" list result in one run — it was never actually cold, just still warm from an earlier run. Worth having the script `FLUSHDB` (or delete matching keys) at the top too, for genuinely clean runs.
- Two changes were temporarily made for this session's stress test (throttle limit bumped to `1_000_000`, Prisma `log: ['query']` enabled) — both have been reverted back to normal (`100`/min throttle, no query logging).

## Prisma Schema

### User model
- `id`, `name`, `email` (unique), `pfp?`, `bio?`, `password?`, `googleId?`
- `loginType`: enum `LOCAL | GOOGLE`, default `LOCAL`
- `emailVerified`: Boolean, default `false`

### Token model
- `id`, `tokenHash`, `expiresAt`, `type`, `userId` (FK to User)
- `type`: enum `REFRESH_TOKEN | RESET_TOKEN | VERIFICATION_TOKEN`

### Product model
- `id`, `name`, `imageUrl?`, `description?`, `price` (Int), `quantity` (Int), `dropTime` (DateTime)
- `userId` (FK to User), `orders Order[]`

### Order model
- `id`, `quantity` (Int), `totalAmount` (Int), `status` (enum `orderStatus`, default `PENDING`)
- `productId` (FK to Product), `userId` (FK to User)
- `orderStatus`: enum `PENDING | PAID | FAILED`

## File Structure
```
src/
  auth/
    dto/login.dto.ts
    dto/signup.dto.ts
    dto/verifyEmail.dto.ts
    dto/forgotPassword.dto.ts
    dto/resetPassword.dto.ts
    dto/resetPasswordQuery.dto.ts
    dto/refresh.dto.ts
    dto/getTokens.dto.ts
    strategies/google.strategy.ts
    auth.controller.ts
    auth.service.ts
    auth.module.ts
  user/
    user.controller.ts
    user.service.ts
    user.module.ts
  token/
    token.service.ts
    token.module.ts
  prisma/
    prisma.service.ts
    prisma.module.ts (Global)
  redis/
    redis.module.ts (Global, provides 'REDIS_CLIENT')
  guards/
    jwt.guard.ts
    google.guard.ts
    guard.module.ts
  email/
    email.service.ts
    email.module.ts
    templates/
      verify-email.html
      reset-password.html
  workers/
    emailWorkers/
      email.processor.ts
      email.module.ts
  interceptors/
    response.interceptor.ts
  filters/
    globalExceptionFilter.ts
    PrismaExceptionFilter.ts
  decorators/
    currentUser.decorator.ts
  product/
    dto/createProduct.dto.ts
    dto/getProducts.dto.ts
    dto/editProduct.dto.ts
    product.controller.ts
    product.service.ts
    product.module.ts
  payment/
    payment.service.ts
    payment.module.ts
  cache/
    cache.interceptor.ts
  main.ts
  app.module.ts
scripts/
  signup-flood.js
  cache-test.js
```

## Next Session Plan
**Cache interceptor is done and verified.** This session built and hardened the custom Redis-backed `CacheInterceptor` from scratch (see above) — distributed lock with ownership-checked atomic acquire/release, watchdog renewal, `timeout()`-guarded regeneration, exponential backoff with jitter for waiters, and correct stale-while-revalidate. Verified under a 200-concurrent load test via Prisma query logging: a stampede on a never-before-cached product collapsed into exactly one DB query.

Plan for next session, in order:
1. **Order module** — the actual core of FluxBuy, and the reason the cache detour happened at all (same "many requests, one shared resource" shape). `POST /products/:id/buy`: Tx1 (reserve stock + create `PENDING` order) -> await `PaymentService.chargeCard` outside any transaction -> Tx2 (finalize order status to `PAID`/`FAILED`, restore stock on failure)
2. **Manual testing** — happy path + forced-failure path (temporarily bump `PaymentService`'s failure rate to 100%)
3. **Concurrent stress test** — extend `scripts/cache-test.js`'s `loadTest` pattern (or a new script) hammering the buy endpoint to surface the overselling bug, then a follow-up "reinforce" pass to fix it

Optional/low-priority leftovers (not blocking, pick up opportunistically):
- Remove dead `Redirect` import from `@nestjs/common` in `auth.service.ts`
- Login alerts via email (new login from unknown device/location)
- `getSingpeProduct` method name typo in `product.controller.ts` (cosmetic)
- Wire up explicit cache invalidation on `editProduct` using the `moduleName`-prefix `SCAN` approach (deferred — TTL-only freshness is fine for now)
- Fix `scripts/cache-test.js`'s `clearDb()` to also flush Redis, not just Postgres, for genuinely clean cold-cache runs
- Uninstall now-unused `@nestjs/cache-manager` / `cache-manager-redis-yet` packages from `package.json`

## Key Decisions & Notes
- Verification/reset tokens: raw `randomBytes(32)` stored as SHA-256 hash in DB (not JWT)
- Transaction ownership pattern: `AuthService` owns `prisma.$transaction`, passes `tx: Prisma.TransactionClient` down to `TokenService` and `UserService`
- `GuardModule` must re-export `TokenModule` so modules using `@UseGuards(JwtGuard)` can resolve `TokenService`
- bcrypt cost 12 ≈ 300-400ms, libuv thread pool = 4 by default → ~10 signups/sec throughput ceiling on one server
- Two Redis connections exist: raw ioredis (RedisModule) + cache-manager (CacheModule) — intentional for now
- Query param DTOs: use `@Query() data: Dto` (no field name), global ValidationPipe handles it
- `forgotPassword` silently returns success even when email not found — security best practice to not leak user existence
- `ScheduleModule.forRoot()` registered in AppModule (`@nestjs/schedule`) — enables `@Cron`/`@Interval`/`@Timeout` on any provider app-wide, no per-module import needed
- `@Interval`/`@Cron` decorator arguments are evaluated at class-definition time (no `this`/DI available) — use `process.env` directly, not `ConfigService`, for these
- `TOKEN_CLEANUP_CRON_INTERVAL_MS` env var controls `TokenService.cleanTokens` interval (default 600000ms / 10min)
- Refresh tokens chosen over httpOnly cookies for multi-client support (Android etc.) — rotation + reuse detection is the mitigation for the resulting XSS exposure on web clients (standard OAuth2 public-client pattern)
- **Google OAuth callback redirect pattern**: the global `ResponseInterceptor` wraps every controller return value in `{ success, data }`, which breaks both raw JSON responses to a browser-redirected request AND Nest's `@Redirect()` decorator (it looks for a top-level `.url`, but the interceptor nests it under `.data`). Solution: `@Res() res: Response` (from `express`) in the callback route — this bypasses the interceptor entirely, call `res.redirect(url)` directly. Service returns the plain URL string; controller performs the redirect.
- **One-time-code token handoff** (OAuth best practice over putting tokens in query string/fragment): callback generates `randomUUID()`, stores `{ accessToken, refreshToken }` in Redis as `tokens-uid-<uid>` with `EX 60`, redirects browser to `FRONTEND_URL/auth/google/:uid`; frontend calls `GET /auth/tokens/:uid` which does get+del (one-time use) and returns the token pair as JSON
- **Argon2id over bcrypt**: switched for security (memory-hardness vs GPU cracking), NOT for throughput — Argon2 has the same libuv-threadpool throughput ceiling as bcrypt. `argon2.verify(hash, plain)` — hash argument first (opposite of bcrypt's `compare(plain, hash)`). No migration needed (local/learning DB, no real users to preserve).
- **`@nestjs/throttler` requires two pieces**: `ThrottlerModule.forRoot(...)` only configures limits — `@Throttle()` decorators are inert metadata unless `ThrottlerGuard` is also registered globally via `{ provide: APP_GUARD, useClass: ThrottlerGuard }` in `AppModule` providers. Default storage is in-memory (fine for single instance; would need Redis-backed storage for multi-instance). Fixed-window algorithm deemed sufficient for auth abuse protection — sliding window would require a custom `ThrottlerStorage` implementation (guard logic stays the same; storage layer owns the algorithm), not a custom guard.
- **NestJS `CacheInterceptor` (`@nestjs/cache-manager`) is a dumb TTL cache**: default `trackBy()` uses `httpAdapter.getRequestUrl(request)` — the full path + query string — as the cache key, and only for GET requests (`trackBy` returns `undefined` for everything else, so POST/PATCH are never cached). Expiry is the *only* eviction mechanism: no write-driven invalidation, no stampede protection, no SWR, no locks, no retries/backoff. Fine for low-traffic reads where staleness for N seconds is acceptable; not fine once you care about thundering-herd on cache-miss.
- **Distributed lock fundamentals (for the custom cache interceptor we're about to build)**:
  - *Acquire* must be one atomic command — `SET key <uuid> NX EX <ttl>`. Two separate "check if locked" + "set lock" calls recreates the same check-then-act race as overselling.
  - *Release* must be ownership-checked AND atomic — "delete `key` only if its value is still my `<uuid>`" via a Lua script (GET+compare+DEL as one op). A blind `DEL` can delete a *different* process's lock if your TTL expired before you finished and someone else acquired it in the meantime.
  - *Lock renewal* ("watchdog" pattern, used by Redlock/BullMQ): periodically re-extend the TTL (also ownership-checked, same Lua-script shape) while work is still running. Lets you use a short TTL (fast recovery if the holder crashes) without it expiring mid-work for healthy long-running work. The renewal timer **must** be cleared on every exit path (success and error) — a forgotten `clearInterval` becomes a zombie that either silently no-ops forever (if ownership-checked) or keeps stealing the lock from future legitimate holders (if not).
  - *Waiters* (lock-not-acquired) need backoff **with jitter** — synchronized retry intervals across many waiters just recreate the stampede at each retry tick.
  - *Stale fallback* needs a cold-cache branch: if no stale value exists yet (first-ever request), there's nothing to serve — fall through to hitting the DB directly instead of waiting on the lock.
  - Known theoretical gap (Martin Kleppmann's Redlock critique): if a renewal tick is delayed past the TTL (GC pause, blocked event loop), the lock can be silently lost mid-work. Acceptable as a "know it exists" footnote for a single-Redis-instance learning project — not something we're solving here.
- **Cache invalidation strategy decided**: "burn the whole shelf" (shared prefix tag + bulk `SCAN` delete) over a reverse-index (per-product → which cache keys reference it). The reverse-index is more precise but needs bookkeeping in both directions — page→products embedded at cache-time is free, but products→pages requires N extra writes per cached page and has no automatic cleanup when a page's TTL expires (stale references pile up forever). The shared-prefix approach over-invalidates (editing one product busts every cached page for that controller) but that's an accepted cost specifically because the stampede-protection lock already makes a burst of post-invalidation misses cheap — not something worth solving precisely for this project.
- **RxJS Observables are lazy/cold, unlike Promises**: a `Promise`'s executor runs immediately on construction; an `Observable` built via `next.handle().pipe(...)` does nothing at all until something subscribes to it. Returning it from `intercept()` lets Nest subscribe on your behalf; for a background/non-blocking trigger, you must call `.subscribe()` yourself — building the pipeline and never subscribing/returning it is a silent no-op.
- **`tap()` accepts an object form** — `tap({ next: (v) => {...}, error: (err) => {...} })` — instead of a single function, letting one operator handle both the success and failure paths of the same Observable (needed so `error` can also run cleanup like `clearInterval` + lock release).
- **RxJS `timeout()` vs a raw `setTimeout`**: `timeout()` is subscribed to the same source doing the work, so it only errors if nothing has emitted by the deadline — if the source finishes first, it does nothing, no manual cancellation needed. A standalone `setTimeout` has no awareness of the work's state and fires unconditionally at its deadline regardless of whether the work already finished; an earlier draft used one to "safety-release" the lock and it directly undermined the watchdog it was paired with (deleting a lock the watchdog was still actively, legitimately renewing). Replaced with `timeout()` piped into the same `next.handle()` call.
- **ioredis's `.set()` takes positional Redis-command-style args**, not an options object — `redis.set(key, value, 'EX', seconds, 'NX')`, mirroring the raw `SET key value [EX seconds] [NX]` command grammar. An options-object form like `{ EX: seconds }` is node-redis v4's API, not ioredis's, and passing one to ioredis silently does nothing useful.
- **Redis Lua scripting via `EVAL`**: `KEYS[]` and `ARGV[]` are separated because Redis Cluster needs to know upfront which arguments are key names (for slot/shard routing) versus incidental data — the `numkeys` argument to `EVAL`/`.eval()` declares how many of the following arguments are keys before the rest fall into `ARGV`.
- **Prisma 7 with `@prisma/adapter-pg` requires `new PrismaClient({ adapter })`** — a bare `new PrismaClient()` throws `PrismaClientInitializationError` now, since the datasource has no `url` in `schema.prisma` and connects via the driver adapter instead.
- **Load-testing gotchas learned from `scripts/cache-test.js`**:
  - The global `ThrottlerGuard` (100 req/min, tracked by client IP) applies to `/product/*` too, since `ProductController` has no `@Throttle()` override — any real burst test needs to either account for 429s or temporarily raise the limit (as done this session).
  - Node's own per-request overhead (event-loop contention parsing/routing many simultaneous connections) is real and shows up even on pure cache-hit paths with zero DB/lock involvement — at 200 concurrent requests, a trivial Redis-only read took 170-300ms versus ~8ms for one sequential request. This inflates the apparent cost of the lock/backoff path too, so raw latency numbers alone don't prove or disprove whether the lock is working — only counting actual DB hits (via query logging) does.
