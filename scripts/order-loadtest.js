// Load-test the drop-purchase flow using autocannon instead of raw Promise.all(fetch(...)).
//
// Why autocannon instead of what order-test.js does:
//   order-test.js fires N requests by opening N raw `fetch` calls at once from a single
//   Node process. Each `fetch` opens its own real OS-level TCP connection. Past a few
//   hundred simultaneous connections, the OS runs out of local ephemeral ports / the
//   process runs out of file descriptors fast enough to hand out, and you get
//   `ETIMEDOUT` — that's a limit of the TEST CLIENT, not the server you're testing.
//
//   autocannon instead opens a fixed, small pool of persistent connections (`connections`
//   below) and pipelines many requests through that same small pool, reusing sockets
//   instead of opening a new one per request. That's how it can simulate thousands of
//   "concurrent users" from one process without hitting the same wall.
//
// Run with: node --env-file=.env scripts/order-loadtest.js [concurrency] [productQuantity]

const autocannon = require('autocannon');
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const Redis = require('ioredis');

const BASE_URL = 'http://localhost:5000';
const DROP_DELAY_MS = 3000; // product drops 3s after creation, same as order-test.js

// ---- Prisma is only used here for setup (clearing/seeding) and the final verification
// read — autocannon never talks to the DB directly, it only ever calls the HTTP API. ----
const pgUrl =
  'postgres://' +
  (process.env.PG_USER || 'postgres') +
  ':' +
  (process.env.PG_PASSWORD || 'admin') +
  '@' +
  (process.env.PG_HOST || 'localhost') +
  ':' +
  (process.env.PG_PORT || 5433) +
  '/' +
  (process.env.PG_DATABASE || 'fluxbuy');

const adapter = new PrismaPg({ connectionString: pgUrl });
const prisma = new PrismaClient({ adapter });

// Stock's live source of truth is now Redis (Postgres's Product.quantity is just an
// eventually-consistent projection SyncWorker writes back every 60s) — verify() needs
// its own client to check the number that's actually authoritative right after a run.
const redis = new Redis({
  port: Number(process.env.REDIS_PORT) || 6379,
  host: process.env.REDIS_HOST || '127.0.0.1',
});

async function clearDb() {
  console.log('Clearing DB...');
  await prisma.payment.deleteMany();
  await prisma.notifyRequest.deleteMany();
  await prisma.order.deleteMany();
  await prisma.token.deleteMany();
  await prisma.product.deleteMany();
  await prisma.user.deleteMany();
  console.log('DB cleared.');
}

async function signup(i) {
  const body = {
    name: `Buyer ${i}`,
    email: `loadtest_${Date.now()}_${i}@mailinator.com`,
    password: 'password123',
  };
  const res = await fetch(`${BASE_URL}/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!json.success)
    throw new Error(`Signup failed (HTTP ${res.status}): ${JSON.stringify(json)}`);
  return json.data.accessToken;
}

// Signups happen sequentially, *before* the timed run starts, on purpose — we want the
// autocannon measurement window to contain only order-placement traffic, not signup
// overhead. This mirrors order-test.js's signupUsers, just kept local to this script so
// the whole flow is readable in one file.
async function signupUsers(n) {
  console.log(`Signing up ${n} buyers...`);
  const tokens = [];
  for (let i = 1; i <= n; i++) {
    tokens.push(await signup(i));
  }
  console.log(`Signed up ${tokens.length} buyers.`);
  return tokens;
}

async function addProduct(token, quantity, dropDelayMs) {
  const body = {
    name: 'Contested Drop (autocannon)',
    quantity,
    price: 10,
    dropTime: new Date(Date.now() + dropDelayMs).toISOString(),
  };
  const res = await fetch(`${BASE_URL}/product/new`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!json.success) throw new Error(`Add product failed: ${JSON.stringify(json)}`);
  return json.data.id;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Accounting check: does the live Redis stock counter equal initial stock minus
// everything actually paid/still-pending? If not, something oversold or a restore
// path silently failed to run.
//
// Checks Redis (stock:<productId>), not Postgres's Product.quantity — Postgres is now
// just an eventually-consistent projection SyncWorker writes back every ~60s, so reading
// it right after a burst either shows a stale (usually pre-run) value, or a partially-
// synced one, neither of which reflects reality yet. Redis is updated synchronously by
// every reservation/restore, so it's the only number worth asserting against here.
async function verify(productId, initialQuantity) {
  console.log('\n--- verifying final state ---');
  const redisStock = Number(await redis.get('stock:' + productId));
  const pgProduct = await prisma.product.findUnique({ where: { id: productId } });
  const orders = await prisma.order.findMany({ where: { productId } });

  const byStatus = orders.reduce((acc, o) => {
    acc[o.status] = (acc[o.status] || 0) + 1;
    return acc;
  }, {});
  console.log('orders by status:', byStatus);

  const paidQuantity = orders
    .filter((o) => o.status === 'PAID')
    .reduce((sum, o) => sum + o.quantity, 0);
  const pendingQuantity = orders
    .filter((o) => o.status === 'PENDING')
    .reduce((sum, o) => sum + o.quantity, 0);

  console.log(`initial stock: ${initialQuantity}, redis stock: ${redisStock}`);
  console.log(
    `postgres stock (informational only, lags until SyncWorker runs): ${pgProduct.quantity}`,
  );
  console.log(`PAID quantity: ${paidQuantity}, PENDING quantity: ${pendingQuantity}`);

  if (redisStock < 0) {
    console.error('FAIL: redis stock went negative — overselling occurred.');
    return false;
  }

  const expectedFinalQuantity = initialQuantity - paidQuantity - pendingQuantity;
  if (redisStock !== expectedFinalQuantity) {
    console.error(
      `FAIL: stock mismatch. expected ${expectedFinalQuantity}, got ${redisStock} ` +
        '(a restore path may not be decrementing/incrementing Redis correctly).',
    );
    return false;
  }

  console.log('PASS: stock accounting is consistent, no overselling detected.');
  return true;
}

const CONCURRENCY = Number(process.argv[2]) || 300; // number of pooled connections AND number of buyers

// Default stock to 90% of buyer count, not a flat number. Each buyer only ever requests
// quantity 1, and the HTTP status code only reflects whether the Redis-gate + Postgres
// reservation succeeded — a request that reserves stock still returns 2xx even if the
// mock payment provider later declines it (that's a separate ~20% failure rate baked
// into PaymentService, orthogonal to this test). So the 2xx rate here is really just
// "stock >= buyers" — a flat default (e.g. 20) meant almost everyone got rejected at any
// realistic concurrency. Scaling stock with concurrency keeps most requests as genuine
// winners by default, so the run actually exercises the Postgres write path under load
// instead of mostly measuring the reject-fast path.
const PRODUCT_QUANTITY = Number(process.argv[3]) || Math.ceil(CONCURRENCY * 0.9);

async function main() {
  await clearDb();

  // Pre-create one buyer per "connection" we're about to open. Each buyer gets exactly
  // one purchase attempt during the run — this mirrors a real flash sale (each shopper
  // buys once), rather than autocannon's usual use-case of hammering one endpoint
  // with a duration-based sustained load.
  const tokens = await signupUsers(CONCURRENCY);
  const sellerToken = tokens[0];
  const productId = await addProduct(sellerToken, PRODUCT_QUANTITY, DROP_DELAY_MS);
  console.log(
    `Created product ${productId} with ${PRODUCT_QUANTITY} units, dropping in ${DROP_DELAY_MS}ms.`,
  );

  console.log('Waiting for drop time to pass...');
  await sleep(DROP_DELAY_MS + 500);

  // requestIndex is shared, mutable, closed-over state. autocannon runs its client loop
  // on the same single Node event loop as this script (no worker threads unless you pass
  // the `workers` option), so ordinary synchronous mutation here is safe — there's no
  // real parallelism to race against, just async interleaving, and this counter is only
  // ever read-then-incremented synchronously inside setupRequest.
  let requestIndex = 0;

  const instance = autocannon({
    url: BASE_URL,
    connections: CONCURRENCY, // size of the reused socket pool
    amount: tokens.length, // stop after exactly this many requests total (one per buyer)
    requests: [
      {
        method: 'POST',
        path: '/order/',
        // autocannon calls this once per request, right before sending it, and lets you
        // mutate the request object (headers/body) dynamically. Without this, every
        // request in the pool would be byte-for-byte identical — which is fine for a
        // generic throughput benchmark, but wrong here: every buyer needs their own auth
        // token (a real drop has many distinct users, not one user hammering the
        // endpoint) and every purchase attempt needs its own unique idempotencyKey
        // (reusing one would make the second attempt hit the idempotency-lock/poll path
        // instead of a fresh reservation attempt).
        setupRequest: (request) => {
          const token = tokens[requestIndex % tokens.length];
          const idempotencyKey = `loadtest-${requestIndex}-${Date.now()}-${Math.random()}`;
          requestIndex++;

          request.headers = {
            ...request.headers,
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
          };
          request.body = JSON.stringify({
            productId,
            quantity: 1,
            idempotencyKey,
            cardDetails: {
              cardNumber: '4242424242424242',
              cvc: 123,
              expireDate: new Date(
                Date.now() + 365 * 24 * 60 * 60 * 1000,
              ).toISOString(),
            },
          });
          return request;
        },
      },
    ],
  });

  // autocannon(opts) returns both an EventEmitter and a Promise. track() attaches the
  // live terminal UI (progress bar + running stats) to that same emitter — purely
  // cosmetic, doesn't change what's being measured. Awaiting `instance` resolves once
  // the run finishes, with the same summary object you'd get from a callback.
  autocannon.track(instance, { renderProgressBar: true });
  const result = await instance;

  // autocannon buckets exact status codes under result.statusCodeStats, e.g.
  // { '201': { count: 20 }, '400': { count: 5 } } — sum the 2xx ones ourselves rather
  // than guessing a fixed status code, since a successful order returns 201 (Created),
  // not 200.
  const twoXxCount = Object.entries(result.statusCodeStats)
    .filter(([code]) => code.startsWith('2'))
    .reduce((sum, [, stat]) => sum + stat.count, 0);

  console.log('\n--- autocannon summary ---');
  console.log(`2xx responses: ${twoXxCount}`);
  console.log('status code breakdown:', result.statusCodeStats);
  console.log(
    `latency (ms) — avg: ${result.latency.average}, p99: ${result.latency.p99}, max: ${result.latency.max}`,
  );
  console.log(`throughput — ${result.requests.average} req/sec average`);
  console.log(`errors: ${result.errors}, timeouts: ${result.timeouts}`);

  await verify(productId, PRODUCT_QUANTITY);
  await prisma.$disconnect();
  redis.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
