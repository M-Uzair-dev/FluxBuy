// Run with env vars loaded, e.g.: node --env-file=.env scripts/cache-test.js
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const Redis = require('ioredis');

const BASE_URL = 'http://localhost:5000';
const PRODUCT_COUNT = 5;
const BURST_COUNT = 20;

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

async function clearDb() {
  console.log('Clearing DB and flushing Redis...');
  await prisma.notifyRequest.deleteMany();
  await prisma.payment.deleteMany();
  await prisma.order.deleteMany();
  await prisma.token.deleteMany();
  await prisma.product.deleteMany();
  await prisma.user.deleteMany();
  await redis.flushdb();
  console.log('DB cleared and Redis flushed.');
}

async function signup() {
  const body = {
    name: 'Cache Tester',
    email: `cache-tester_${Date.now()}@mailinator.com`,
    password: 'password123',
  };
  const res = await fetch(`${BASE_URL}/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!json.success) throw new Error(`Signup failed: ${JSON.stringify(json)}`);
  console.log(`Signed up as ${body.email}`);
  return json.data.accessToken;
}

async function addProduct(token, i) {
  const body = {
    name: `Test Product ${i}`,
    quantity: 100,
    price: 10,
    dropTime: new Date(Date.now() + 60_000).toISOString(),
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

async function timedGet(path) {
  const start = Date.now();
  const res = await fetch(`${BASE_URL}${path}`);
  await res.json().catch(() => null);
  return { time: Date.now() - start, status: res.status };
}

async function testListCache() {
  console.log('\n--- GET /product/ (list) ---');
  const cold = await timedGet('/product/');
  const warm = await timedGet('/product/');
  console.log(`cold: ${cold.time}ms, warm: ${warm.time}ms`);
}

async function testSingleCache(id) {
  console.log(`\n--- GET /product/${id} (single) ---`);
  const cold = await timedGet(`/product/${id}`);
  const warm = await timedGet(`/product/${id}`);
  console.log(`cold: ${cold.time}ms, warm: ${warm.time}ms`);
}

function stats(timings) {
  const sorted = [...timings].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    min: sorted[0],
    max: sorted[sorted.length - 1],
    avg: Math.round(sum / sorted.length),
    median: sorted[Math.floor(sorted.length / 2)],
    p95: sorted[Math.floor(sorted.length * 0.95)],
  };
}

async function loadTest(label, path, concurrency) {
  console.log(`\n--- load test: ${label} (${concurrency} concurrent) ---`);
  const start = Date.now();
  const results = await Promise.all(
    Array.from({ length: concurrency }, () => timedGet(path)),
  );
  const wall = Date.now() - start;

  const ok = results.filter((r) => r.status === 200);
  const throttled = results.filter((r) => r.status === 429);
  const other = results.filter((r) => r.status !== 200 && r.status !== 429);

  console.log(`wall time: ${wall}ms`);
  console.log(
    `success: ${ok.length}, throttled (429): ${throttled.length}, other errors: ${other.length}`,
  );
  if (ok.length > 0) {
    const s = stats(ok.map((r) => r.time));
    console.log(
      `success latency - min: ${s.min}ms, median: ${s.median}ms, p95: ${s.p95}ms, max: ${s.max}ms, avg: ${s.avg}ms`,
    );
  }
  console.log(`throughput: ${(concurrency / (wall / 1000)).toFixed(1)} req/s`);
}

const CONCURRENCY = Number(process.argv[2]) || 200;

async function main() {
  await clearDb();
  const token = await signup();

  const productIds = [];
  for (let i = 1; i <= PRODUCT_COUNT; i++) {
    productIds.push(await addProduct(token, i));
  }
  console.log(`Created ${productIds.length} products.`);

  await testListCache();
  await testSingleCache(productIds[0]);

  // last product hasn't been GET'd yet, so this is a genuinely cold cache
  await loadTest(
    `cold single product`,
    `/product/${productIds[productIds.length - 1]}`,
    CONCURRENCY,
  );
  await loadTest('warm list (already cached above)', '/product/', CONCURRENCY);

  await prisma.$disconnect();
  redis.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
