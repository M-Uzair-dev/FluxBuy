import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service';
import Redis from 'ioredis';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';

const REDIS_STOCK_RESERVE_LUA = `
    local current_stock = tonumber(redis.call("get", KEYS[1]) or 0)
    local reserve_amount = tonumber(ARGV[1])

    if current_stock >= reserve_amount then
      redis.call("expire", KEYS[1], 120)
      return redis.call("decrby", KEYS[1], reserve_amount)
    else
      return -1
    end
`;

@Injectable()
export class OrderService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject('REDIS_CLIENT') private readonly redis: Redis,
    @InjectQueue('payment') private readonly paymentQueue: Queue,
  ) {}

  async placeOrder(
    userId: string,
    productId: string,
    quantity: number,
    cardDetails: {
      cardNumber: string;
      expireDate: Date;
    },
    idempotencyKey: string,
  ) {
    let intervalId;
    try {
      // Acquire the lock for this order
      const key = 'order:lock:' + idempotencyKey;
      const lockOrder = await this.redis.set(key, 1, 'EX', 2, 'NX');

      // Check if we got the lock
      if (!lockOrder) {
        // this means we didn't get the lock, so we must wait for the acquirer.
        return this.pollForRequest(key);
      }

      // we have the lock with a ttl of 2, we much keep renewing it as long as we are processing.
      intervalId = setInterval(() => {
        this.redis.expire(key, 2);
      }, 1000);

      // make sure this user doesnt already has a pending order in progress.

      const product = await this.prisma.product.findUnique({
        where: { id: productId },
        select: {
          price: true,
          dropTime: true,
          quantity: true,
          orders: {
            where: { userId, status: 'PENDING' },
            take: 1,
          },
        },
      });

      if (!product || product.dropTime > new Date())
        throw new BadRequestException(
          "Either the product was deleted, or hasn't dropped yet.",
        );

      if (product.orders[0]) {
        return product.orders[0];
      }

      const stockKey = 'stock:' + productId;

      await this.redis.set(
        stockKey,
        JSON.stringify(product.quantity),
        'EX',
        120,
        'NX',
      );

      const RemainingStock = Number(
        await this.redis.eval(REDIS_STOCK_RESERVE_LUA, 1, stockKey, quantity),
      );
      if (RemainingStock < 0) {
        await this.prisma.notifyRequest.upsert({
          where: {
            userId_productId: {
              userId,
              productId,
            },
          },
          update: {
            quantity,
          },
          create: {
            userId,
            productId,
            quantity,
          },
        });
        throw new BadRequestException(
          'Product does not have sufficient quantity.',
        );
      }

      // reserve the product stock, and create the order record

      let order;
      try {
        await this.redis.sadd('sync:products:stock', productId);
        order = await this.prisma.order.create({
          data: {
            quantity,
            productId,
            userId,
            totalAmount: product.price * quantity,
          },
        });
      } catch (e) {
        await this.redis.incrby(stockKey, quantity);
        console.log('Order creation failed: ', e);
        throw e;
      }

      // call the payment provider with card details
      const paymentData = {
        cardDetails,
        order,
        stockKey,
        key,
      };
      await this.redis.set(key, JSON.stringify(order), 'EX', 10);
      await this.paymentQueue.add('charge-card', paymentData);
      return order;
    } catch (e) {
      throw e;
    } finally {
      // on any case of error or success, we stop the watchdog renewal.
      clearInterval(intervalId);
    }
  }

  async getOrders(userId: string, page = 1, pageSize = 10) {
    const [orders, total] = await this.prisma.$transaction([
      this.prisma.order.findMany({
        where: { userId },
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: { createdAt: 'desc' },
        include: {
          product: {
            select: { name: true, imageUrl: true },
          },
        },
      }),
      this.prisma.order.count({ where: { userId } }),
    ]);

    return {
      orders,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
      total,
    };
  }

  async getOrderById(userId: string, orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, userId },
      include: {
        product: {
          select: { name: true, imageUrl: true },
        },
      },
    });
    if (!order) throw new NotFoundException('Order not found!');
    return order;
  }

  sleep(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  async pollForRequest(key: string) {
    const waitMS = 500; // poll every 500ms
    let maxRetries = 10; // poll for a max of 10 retries, which means for 5 seconds.

    while (maxRetries > 0) {
      const data = await this.redis.get(key);
      if (data && data !== '1') return JSON.parse(data);
      await this.sleep(waitMS);
      maxRetries--;
    }
    throw new BadRequestException('An order is already in process.');
  }
}
