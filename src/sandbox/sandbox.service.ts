import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { PrismaService } from '../common/prisma/prisma.service';
import { TokenService } from '../common/token/token.service';
import { ProductService } from '../product/product.service';

type OrderStatusName = 'PENDING' | 'PROCESSING' | 'PAID' | 'FAILED';

const SELLER_EMAIL = 'sandbox-seller@fluxbuy.test';
const BUYER_DOMAIN = '@fluxbuy.test';

const DEFAULT_ARM_SECONDS = 5;
const DEFAULT_PRICE = 100;

/** Matches the TTL `OrderService` uses when it populates a cold stock key. */
const STOCK_KEY_TTL_SECONDS = 120;

/** Ceiling on `changed` rows per snapshot, so a huge first call can't blow up. */
const MAX_CHANGED_ORDERS = 5000;

const emptyTally = (): Record<OrderStatusName, number> => ({
  PENDING: 0,
  PROCESSING: 0,
  PAID: 0,
  FAILED: 0,
});

/**
 * Read-mostly support endpoints for the sandbox frontend. Registered only when
 * SANDBOX_ENABLED=true, and deliberately unauthenticated — the env flag is the
 * gate. Nothing here is on any request path used by real traffic.
 */
@Injectable()
export class SandboxService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject('REDIS_CLIENT') private readonly redis: Redis,
    private readonly tokenService: TokenService,
    private readonly productService: ProductService,
    @InjectQueue('payment') private readonly paymentQueue: Queue,
  ) {}

  /**
   * ioredis queues commands while disconnected and retries indefinitely, so
   * touching Redis when it's down makes a request hang rather than fail. For an
   * observability tool that is the worst possible failure mode — the dashboard
   * freezes instead of reporting what's wrong — so every Redis touch below is
   * gated on the connection actually being ready.
   */
  private get redisReady(): boolean {
    return this.redis.status === 'ready';
  }

  async snapshot(productId: string, since?: string) {
    // Captured BEFORE the queries. The client uses it as its next cursor, so a
    // row updated while these queries run has updatedAt >= serverTime and gets
    // picked up next tick rather than being skipped. A row updated in the same
    // millisecond may be returned twice — harmless, because the client applies
    // status as a set, not a delta. Using the server's clock also means browser
    // clock skew can never drop a row.
    const serverTime = new Date();

    const product = await this.prisma.product.findUnique({
      where: { id: productId },
      select: {
        id: true,
        name: true,
        price: true,
        quantity: true,
        dropTime: true,
      },
    });
    if (!product) throw new NotFoundException('Product not found!');

    const stockKey = 'stock:' + productId;
    const redisAvailable = this.redisReady;

    const [rawStock, grouped, changed, queue] = await Promise.all([
      redisAvailable ? this.redis.get(stockKey) : Promise.resolve(null),
      this.prisma.order.groupBy({
        by: ['status'],
        where: { productId },
        _count: { _all: true },
        _sum: { quantity: true },
      }),
      this.prisma.order.findMany({
        where: {
          productId,
          ...(since ? { updatedAt: { gt: new Date(since) } } : {}),
        },
        select: {
          id: true,
          status: true,
          quantity: true,
          updatedAt: true,
          payment: { select: { status: true } },
        },
        orderBy: { updatedAt: 'asc' },
        take: MAX_CHANGED_ORDERS,
      }),
      // BullMQ talks to the same Redis, so this needs the same gate.
      redisAvailable
        ? this.paymentQueue.getJobCounts('waiting', 'active', 'delayed')
        : Promise.resolve<Record<string, number>>({}),
    ]);

    const counts = emptyTally();
    const units = emptyTally();
    for (const row of grouped) {
      counts[row.status] = row._count._all;
      units[row.status] = row._sum.quantity ?? 0;
    }

    // Redis is the live source of truth for stock. null means either the key
    // lapsed (120s TTL after the last purchase — a legitimate state) or Redis is
    // unreachable; `redisAvailable` is what tells those two apart.
    const stock = rawStock === null ? null : Number(rawStock);

    // FAILED orders have already had their stock returned to Redis by
    // PaymentWorker or CleanupWorker, so they hold no reservation.
    const heldUnits = units.PENDING + units.PROCESSING + units.PAID;

    return {
      serverTime: serverTime.toISOString(),
      product: {
        id: product.id,
        name: product.name,
        price: product.price,
        // Written by SyncWorker every 60s. Lags Redis by design; exposed so the
        // dashboard can show the projection disagreeing with the truth.
        projectedQuantity: product.quantity,
        dropTime: product.dropTime.toISOString(),
        hasDropped: product.dropTime <= serverTime,
      },
      stock,
      redisAvailable,
      queue: {
        waiting: Number(queue.waiting ?? 0),
        active: Number(queue.active ?? 0),
        delayed: Number(queue.delayed ?? 0),
      },
      counts,
      units,
      accounting: {
        heldUnits,
        // Conservation invariant: stock + held units is constant for the life of
        // the drop. Every transition preserves it — a new order moves one unit
        // from stock to held, a failed payment moves it back. The client
        // baselines this once and asserts it never drifts, which is the
        // zero-oversell claim checked continuously rather than only at the end.
        conserved: stock === null ? null : stock + heldUnits,
      },
      changed: changed.map((order) => ({
        id: order.id,
        status: order.status,
        quantity: order.quantity,
        updatedAt: order.updatedAt.toISOString(),
        // A FAILED order with no Payment row was swept by CleanupWorker while
        // its payment job was still queued — the race fingerprint that
        // order-race-test.js prints. FAILED *with* a Payment row was genuinely
        // declined by the provider. The UI renders these differently.
        paymentStatus: order.payment?.status ?? null,
      })),
      truncated: changed.length === MAX_CHANGED_ORDERS,
    };
  }

  async createBuyers(count: number) {
    const rows = Array.from({ length: count }, (_, index) => {
      const label = String(index + 1).padStart(4, '0');
      return {
        email: `sandbox-buyer-${label}${BUYER_DOMAIN}`,
        name: `Sandbox Buyer ${label}`,
        emailVerified: true,
      };
    });

    // Idempotent: reuses the pool across runs and creates only what's missing.
    // These users have no password (nullable in the schema) — they exist purely
    // to hold an id and can never log in by credentials.
    await this.prisma.user.createMany({ data: rows, skipDuplicates: true });

    const users = await this.prisma.user.findMany({
      where: { email: { in: rows.map((row) => row.email) } },
      select: { id: true, email: true },
      orderBy: { email: 'asc' },
    });

    // Access tokens only. generateTokens would also persist a refresh-token row
    // per buyer — a thousand useless writes for a pool that never rotates.
    return {
      buyers: users.map((user) => ({
        userId: user.id,
        email: user.email,
        accessToken: this.tokenService.generateAccessToken(user.id),
      })),
    };
  }

  async createDrop(
    stock: number,
    name?: string,
    price?: number,
    armSeconds: number = DEFAULT_ARM_SECONDS,
  ) {
    const seller = await this.prisma.user.upsert({
      where: { email: SELLER_EMAIL },
      update: {},
      create: {
        email: SELLER_EMAIL,
        name: 'Sandbox Seller',
        emailVerified: true,
      },
      select: { id: true },
    });

    // Goes through the real addProduct, which rejects a past dropTime — hence
    // the arming window rather than an already-open drop.
    const dropTime = new Date(Date.now() + armSeconds * 1000);
    const product = await this.productService.addProduct(
      name ?? `Sandbox Drop ${new Date().toISOString()}`,
      price ?? DEFAULT_PRICE,
      stock,
      seller.id,
      dropTime,
    );

    // Populate the same key OrderService would populate on a cold read, with the
    // same NX + TTL, so the dashboard shows real stock before the first order
    // instead of null. Strictly a nicety — placeOrder repopulates it cold anyway
    // — so it is skipped rather than allowed to hang when Redis is unreachable.
    if (this.redisReady) {
      await this.redis.set(
        'stock:' + product.id,
        stock,
        'EX',
        STOCK_KEY_TTL_SECONDS,
        'NX',
      );
    }

    return {
      productId: product.id,
      name: product.name,
      price: product.price,
      stock,
      dropTime: dropTime.toISOString(),
      armSeconds,
    };
  }
}
