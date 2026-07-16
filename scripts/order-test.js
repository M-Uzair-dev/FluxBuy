// Run with env vars loaded, e.g.: node --env-file=.env scripts/order-test.js [concurrency]
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');

const BASE_URL = 'http://localhost:5000';
const PRODUCT_QUANTITY = 20;
const DROP_DELAY_MS = 3000; // product drops 3s after creation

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

async function clearDb() {
  console.log('Clearing DB...');
  // Payment -> NotifyRequest -> Order -> Token -> Product -> User (FK-safe order)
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
    email: `order-tester_${Date.now()}_${i}@mailinator.com`,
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
    name: 'Contested Drop',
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

async function buy(token, productId, quantity) {
  const body = {
    productId,
    quantity,
    idempotencyKey: `${token}-${productId}-${Date.now()}-${Math.random()}`,
    cardDetails: {
      cardNumber: '4242424242424242',
      cvc: 123,
      expireDate: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(),
    },
  };
  const res = await fetch(`${BASE_URL}/order/`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function runBurst(tokens, productId, maxQtyPerBuyer) {
  console.log(
    `\n--- firing ${tokens.length} concurrent buy(1-${maxQtyPerBuyer}) requests ---`,
  );
  const results = await Promise.all(
    tokens.map((token) =>
      buy(token, productId, 1 + Math.floor(Math.random() * maxQtyPerBuyer)),
    ),
  );

  const succeeded = results.filter((r) => r.status === 201 || r.status === 200);
  const rejected = results.filter((r) => r.status !== 201 && r.status !== 200);

  console.log(`responded 2xx: ${succeeded.length}, rejected: ${rejected.length}`);
  const rejectReasons = {};
  for (const r of rejected) {
    const msg = r.json?.message || `HTTP ${r.status}`;
    rejectReasons[msg] = (rejectReasons[msg] || 0) + 1;
  }
  if (Object.keys(rejectReasons).length > 0) {
    console.log('rejection breakdown:', rejectReasons);
  }

  return results;
}

async function verify(productId, initialQuantity) {
  console.log('\n--- verifying final DB state ---');
  const product = await prisma.product.findUnique({ where: { id: productId } });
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

  console.log(`initial stock: ${initialQuantity}, final stock: ${product.quantity}`);
  console.log(`PAID quantity: ${paidQuantity}, PENDING quantity: ${pendingQuantity}`);

  if (product.quantity < 0) {
    console.error('FAIL: product quantity went negative — overselling occurred.');
    return false;
  }

  const expectedFinalQuantity = initialQuantity - paidQuantity - pendingQuantity;
  if (product.quantity !== expectedFinalQuantity) {
    console.error(
      `FAIL: stock mismatch. expected ${expectedFinalQuantity}, got ${product.quantity} ` +
        '(FAILED orders may not be restoring stock correctly, or a race let stock go inconsistent).',
    );
    return false;
  }

  console.log('PASS: stock accounting is consistent, no overselling detected.');
  return true;
}

const CONCURRENCY = Number(process.argv[2]) || 50;
const QUANTITY = Number(process.argv[3]) || PRODUCT_QUANTITY;
const MAX_QTY_PER_BUYER = Number(process.argv[4]) || 1;

async function main() {
  await clearDb();

  const tokens = await signupUsers(CONCURRENCY);
  const sellerToken = tokens[0];
  const productId = await addProduct(sellerToken, QUANTITY, DROP_DELAY_MS);
  console.log(
    `Created product ${productId} with ${QUANTITY} units, dropping in ${DROP_DELAY_MS}ms.`,
  );

  console.log(`Waiting for drop time to pass...`);
  await sleep(DROP_DELAY_MS + 500);

  await runBurst(tokens, productId, MAX_QTY_PER_BUYER);
  await verify(productId, QUANTITY);

  await prisma.$disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
