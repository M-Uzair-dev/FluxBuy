// Race-forcing test for the PaymentWorker <-> cleanupWorker collision.
//
// The bug we're verifying is fixed: an order sits non-terminal past cleanup's 60s
// abandonment threshold WHILE its payment job is still queued. cleanupWorker sweeps it
// (marks FAILED, restores stock in Redis); later PaymentWorker finally dequeues that same
// job. With the fix, PaymentWorker's atomic PENDING->PROCESSING claim returns count 0
// (cleanup already moved it out of PENDING), so it declines to charge and touches no
// stock. Without the fix, it would charge for real and double-restore / oversell.
//
// HOW WE FORCE IT WITHOUT EDITING ANY APP SOURCE:
//   PaymentWorker is concurrency 10 and chargeCard takes ~1-4s, so the queue drains at
//   ~4 orders/sec. Fire N winning orders at once and the back of the queue won't be
//   reached for ~N/4 seconds. With N=400 the tail waits ~100s -- comfortably past the
//   60s cleanup threshold -- so cleanup sweeps the still-queued tail. Exactly the race.
//
// Run with: node --env-file=.env scripts/order-race-test.js [buyers] [settleTimeoutSec]

const autocannon = require('autocannon');
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const Redis = require('ioredis');

const BASE_URL = 'http://localhost:5000';
const DROP_DELAY_MS = 3000;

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
const redis = new Redis({
  port: Number(process.env.REDIS_PORT) || 6379,
  host: process.env.REDIS_HOST || '127.0.0.1',
});

const BUYERS = Number(process.argv[2]) || 400;
// Stock == buyers so (nearly) every request wins its reservation and becomes a PENDING
// order with a queued payment job -- that queued backlog is the whole point. A rejected
// order never enters the payment queue, so it can't exercise the race.
const PRODUCT_QUANTITY = BUYERS;
const SETTLE_TIMEOUT_MS = (Number(process.argv[3]) || 360) * 1000;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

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
  const res = await fetch(`${BASE_URL}/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: `Buyer ${i}`,
      email: `race_${Date.now()}_${i}@mailinator.com`,
      password: 'password123',
    }),
  });
  const json = await res.json();
  if (!json.success)
    throw new Error(`Signup failed (HTTP ${res.status}): ${JSON.stringify(json)}`);
  return json.data.accessToken;
}

// Batched-parallel signups. order-loadtest.js does these strictly sequentially to keep its
// autocannon measurement window clean, but this test doesn't measure latency, so we just
// want the seed done fast. argon2 is CPU-bound on a 4-thread libuv pool, so small batches
// keep it saturated without opening hundreds of sockets at once.
async function signupUsers(n) {
  console.log(`Signing up ${n} buyers (batched)...`);
  const tokens = [];
  const BATCH = 20;
  for (let start = 0; start < n; start += BATCH) {
    const batch = [];
    for (let i = start; i < Math.min(start + BATCH, n); i++) batch.push(signup(i));
    tokens.push(...(await Promise.all(batch)));
    process.stdout.write(`\r  ${tokens.length}/${n}`);
  }
  console.log(`\n  done.`);
  return tokens;
}

async function addProduct(token, quantity, dropDelayMs) {
  const res = await fetch(`${BASE_URL}/product/new`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      name: 'Race Drop',
      quantity,
      price: 10,
      dropTime: new Date(Date.now() + dropDelayMs).toISOString(),
    }),
  });
  const json = await res.json();
  if (!json.success) throw new Error(`Add product failed: ${JSON.stringify(json)}`);
  return json.data.id;
}

async function statusCounts(productId) {
  const orders = await prisma.order.findMany({
    where: { productId },
    select: { status: true },
  });
  return orders.reduce((acc, o) => {
    acc[o.status] = (acc[o.status] || 0) + 1;
    return acc;
  }, {});
}

// Poll until nothing is left PENDING or PROCESSING (everything reached a terminal state),
// or we hit the timeout. This is the "wait for the queue to drain AND cleanup to reconcile
// the swept tail" step -- both take real wall-clock time here.
async function waitForSettle(productId) {
  console.log('\nWaiting for all orders to reach a terminal state...');
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const counts = await statusCounts(productId);
    const inflight = (counts.PENDING || 0) + (counts.PROCESSING || 0);
    const stock = await redis.get('stock:' + productId);
    console.log(
      `  [t+${Math.round((SETTLE_TIMEOUT_MS - (deadline - Date.now())) / 1000)}s] ` +
        `PENDING=${counts.PENDING || 0} PROCESSING=${counts.PROCESSING || 0} ` +
        `PAID=${counts.PAID || 0} FAILED=${counts.FAILED || 0} redisStock=${stock}`,
    );
    if (inflight === 0) {
      console.log('  settled.');
      return true;
    }
    await sleep(5000);
  }
  console.error('  TIMEOUT: orders still non-terminal after settle window.');
  return false;
}

async function verify(productId, initialQuantity) {
  console.log('\n--- verifying final state ---');
  const redisStock = Number(await redis.get('stock:' + productId));
  const orders = await prisma.order.findMany({
    where: { productId },
    include: { payment: { select: { id: true } } },
  });

  const byStatus = orders.reduce((acc, o) => {
    acc[o.status] = (acc[o.status] || 0) + 1;
    return acc;
  }, {});
  const paidUnits = orders
    .filter((o) => o.status === 'PAID')
    .reduce((s, o) => s + o.quantity, 0);
  const nonTerminal = orders.filter(
    (o) => o.status === 'PENDING' || o.status === 'PROCESSING',
  ).length;

  // The race fingerprint: a FAILED order with NO Payment row was failed by cleanup while
  // its payment job was still queued (chargeCard never ran, so no Payment record was ever
  // created). A FAILED order WITH a Payment row was a genuine provider decline. If the
  // former is > 0, the race path actually executed -- the test isn't passing vacuously.
  const failed = orders.filter((o) => o.status === 'FAILED');
  const sweptByCleanup = failed.filter((o) => !o.payment).length;
  const failedByProvider = failed.filter((o) => o.payment).length;

  console.log('orders by status:', byStatus);
  console.log(
    `race fingerprint -> FAILED-swept-by-cleanup (no payment row): ${sweptByCleanup}, ` +
      `FAILED-by-provider (has payment row): ${failedByProvider}`,
  );
  console.log(
    `initial=${initialQuantity}  redisStock=${redisStock}  paidUnits=${paidUnits}  ` +
      `redisStock+paid=${redisStock + paidUnits}`,
  );

  let ok = true;
  if (nonTerminal !== 0) {
    console.error(`FAIL: ${nonTerminal} orders never settled.`);
    ok = false;
  }
  if (redisStock < 0) {
    console.error('FAIL: redis stock negative -> overselling.');
    ok = false;
  }
  if (paidUnits > initialQuantity) {
    console.error(
      `FAIL: ${paidUnits} units sold from ${initialQuantity} stock -> overselling.`,
    );
    ok = false;
  }
  if (redisStock + paidUnits !== initialQuantity) {
    console.error(
      `FAIL: accounting off. redisStock(${redisStock}) + paid(${paidUnits}) ` +
        `!= initial(${initialQuantity}). A restore ran too many/few times.`,
    );
    ok = false;
  }
  if (sweptByCleanup === 0) {
    console.warn(
      'WARN: no cleanup-swept orders -> the race window never opened. ' +
        'Accounting held, but this run did not actually exercise the collision. ' +
        'Try more buyers or a slower machine.',
    );
  }

  console.log(ok ? '\nPASS: accounting consistent, no oversell.' : '\nFAILED.');
  return ok;
}

async function main() {
  console.log(
    `Race test: ${BUYERS} buyers, ${PRODUCT_QUANTITY} stock, ` +
      `settle timeout ${SETTLE_TIMEOUT_MS / 1000}s.`,
  );
  await clearDb();

  const tokens = await signupUsers(BUYERS);
  const productId = await addProduct(tokens[0], PRODUCT_QUANTITY, DROP_DELAY_MS);
  console.log(`Product ${productId} created; waiting for drop...`);
  await sleep(DROP_DELAY_MS + 500);

  let requestIndex = 0;
  const instance = autocannon({
    url: BASE_URL,
    connections: Math.min(BUYERS, 200),
    amount: BUYERS,
    requests: [
      {
        method: 'POST',
        path: '/order/',
        setupRequest: (request) => {
          const token = tokens[requestIndex % tokens.length];
          const idempotencyKey = `race-${requestIndex}-${Date.now()}-${Math.random()}`;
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
              expireDate: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(),
            },
          });
          return request;
        },
      },
    ],
  });
  autocannon.track(instance, { renderProgressBar: true });
  const result = await instance;

  const twoXx = Object.entries(result.statusCodeStats)
    .filter(([c]) => c.startsWith('2'))
    .reduce((s, [, v]) => s + v.count, 0);
  console.log(
    `\nburst done: ${twoXx} orders placed (2xx), errors=${result.errors}, timeouts=${result.timeouts}`,
  );
  console.log('immediately after burst:', await statusCounts(productId));

  await waitForSettle(productId);
  const ok = await verify(productId, PRODUCT_QUANTITY);

  await prisma.$disconnect();
  redis.disconnect();
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
