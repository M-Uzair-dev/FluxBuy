# FluxBuy Drop Sandbox

A load-testing visualiser for FluxBuy's drop-purchase pipeline. Fire N buyers at a
drop and watch requests get reserved, queued, charged, declined, or swept — live.

Plain HTML/CSS/ES modules. No build step, no dependencies.

> **Do not open `index.html` by double-clicking it.** It is built from ES modules,
> which browsers refuse to load over `file://` — the page renders but none of its
> JavaScript runs, so no button does anything. It must be served over HTTP (step 2
> below). The page detects this case and tells you, but it's easier to avoid.

## Running it

**1. Enable the sandbox routes on the backend.** In `.env`:

```
SANDBOX_ENABLED=true
```

Then start the backend normally (`npm run start:dev`). The `/sandbox/*` routes only
exist when that flag is `true` — if it's unset, the dashboard will report 404s.

**2. Serve this folder over HTTP.** It uses ES modules, which browsers refuse to
load from `file://`, so opening `index.html` directly will not work:

```bash
npx serve frontend        # or: python -m http.server 5500 --directory frontend
```

**3. Open the served URL** and set the **API** field to your backend origin
(defaults to `http://localhost:5000`, persisted in localStorage).

## Using it

1. **Arm pool** — provisions reusable `sandbox-buyer-NNNN@fluxbuy.test` users and
   mints 15-minute access tokens. Re-arm if you leave it idle longer than that.
2. **Create drop** — a fresh product opening a few seconds out. The countdown
   exists because `ProductService.addProduct` rejects a `dropTime` in the past, and
   it's what lets every buyer fire at T-0 instead of trickling in.
3. **Fire buyers** — sends every order at once.

**Replay duplicate** re-sends one buyer's request with the same `idempotencyKey`;
the backend should return the original order rather than reserve a second unit.

### Watching a load-test script instead

The dashboard reads backend state, so it doesn't care who generates the traffic.
Paste a `productId` into **observe product id** (or load
`?productId=<id>`) to visualise a run driven by `scripts/order-loadtest.js` or
`scripts/order-race-test.js`. Orders the dashboard didn't fire render as hollow
dots.

To see **cleanup sweeps**, use a burst big enough to starve the payment queue —
the worker charges ~4/sec, so a few hundred buyers pushes the queue tail past
`CleanupWorker`'s 60s threshold while jobs are still waiting. Those orders finish
`FAILED` with no `Payment` row and get their own colour and wipe animation.

## Reading the display

**Lanes.** Fired (queued in browser) → In flight → Reserved (`PENDING`) →
Charging (`PROCESSING`), then terminal buckets: Paid, Declined, Swept by cleanup,
Rejected at door.

Lock acquisition and the Lua stock reservation happen *inside* the in-flight
window. They aren't separately observable from outside the request, so they get no
lane of their own rather than a fabricated one.

**Conservation invariant.** `Redis stock + reserved units` must stay constant for
the life of the drop. Every transition preserves it: a new order moves a unit from
stock to reserved, a failed payment moves it back. The panel goes red the moment it
drifts, which is the zero-oversell claim checked continuously rather than only at
the end of a run.

**Redis vs Postgres.** The big number is Redis — the live source of truth. The
`Postgres projection` line underneath is `Product.quantity`, which `SyncWorker`
writes every 60s and which therefore lags by design. Seeing the two disagree is
correct behaviour, not a bug.

## Known limitations

- **Browser bursts are not a concurrency benchmark.** Browsers cap connections per
  origin at 6 over HTTP/1.1, so 1000 `fetch` calls trickle through 6 lanes rather
  than arriving together. `scripts/order-loadtest.js` remains the source of real
  high-concurrency numbers; use observe mode to visualise it. HTTP/2 would raise
  this to ~100 concurrent streams but needs TLS.
- **The `Concurrent` control must stay below 6, and this is not cosmetic.** The
  burst and the snapshot poll share one 6-connection pool. Firing everything at
  once puts hundreds of requests ahead of the poll, which then cannot get a
  connection until the burst drains — measured at **2873ms for a poll issued
  150ms into a 400-request flood, versus 21ms with the pool bounded to 5**.
  Because every server-driven lane transition (`Reserved → Charging → Paid`)
  arrives via that poll, an unbounded burst makes the pipeline look frozen after
  `Reserved` and then resolve all at once. The bounded pool costs ~14% burst
  wall-clock and keeps the pipeline live throughout.
- **~1s polling** means sub-second transitions aren't individually visible. The
  in-flight lane is a window, not a timeline.
- Lanes clip their dots past what fits; the per-lane count stays accurate.
- Buyer tokens last 15 minutes.
