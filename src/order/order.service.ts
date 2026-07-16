import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service';
import { PaymentService } from '../payment/payment.service';
import Redis from 'ioredis';
import { Prisma } from '@prisma/client';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { PrismaClient } from '@prisma/client/extension';

const REDIS_STOCK_RESERVE_LUA = `
    local current_stock = tonumber(redis.call("get", KEYS[1]) or 0)
    local reserve_amount = tonumber(ARGV[1])

    if current_stock >= reserve_amount then
      return redis.call("decrby", KEYS[1], reserve_amount)
    else
      return -1
    end
`;

async function orderProduct(
  productId: string,
  quantity: number,
  userId: string,
  tx: Prisma.TransactionClient,
  redis: Redis,
) {
  let product;
  try {
    product = await tx.product.update({
      where: {
        id: productId,
        dropTime: {
          lt: new Date(),
        },
      },
      data: {
        quantity: {
          decrement: quantity,
        },
      },
    });
  } catch (e: any) {
    redis.incrby('stock:' + productId, quantity);
    if (e.code === 'P2025') {
      throw new BadRequestException(
        "Wither the product doesnt exist, or it hasn't dropped yet. Please check again.",
      );
    } else throw e;
  }
  return await tx.order.create({
    data: {
      productId,
      quantity,
      totalAmount: product.price * quantity,
      userId: userId,
    },
  });
}

@Injectable()
export class OrderService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly paymentService: PaymentService,
    @Inject('REDIS_CLIENT') private readonly redis: Redis,
    @InjectQueue('email') private readonly emailQueue: Queue,
  ) {}

  async placeOrder(
    userId: string,
    productId: string,
    quantity: number,
    cardDetails: {
      cardNumber: string;
      cvc: number;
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

      const existingOrder = await this.prisma.order.findFirst({
        where: {
          userId,
          productId,
          status: 'PENDING',
        },
      });

      if (existingOrder) {
        await this.redis.set(key, JSON.stringify(existingOrder), 'EX', 10);
        return existingOrder;
      }

      const stockKey = 'stock:' + productId;

      const setInitialQuantity = await this.redis.set(
        stockKey,
        -1,
        'EX',
        2,
        'NX',
      );

      if (setInitialQuantity) {
        let StockIntervalId = setInterval(() => {
          this.redis.expire(stockKey, 2);
        }, 1000);

        let product = await this.prisma.product.findUnique({
          where: {
            id: productId,
          },
          select: {
            quantity: true,
          },
        });
        if (!product) {
          clearInterval(StockIntervalId);
          await this.redis.del(stockKey);
          throw new NotFoundException('Product Not Found!');
        }
        clearInterval(StockIntervalId);
        await this.redis.set(
          stockKey,
          JSON.stringify(product.quantity),
          'EX',
          60,
        );
      } else {
        await this.pollForQuantity(stockKey);
      }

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

      // reserver the product stock, and create the order record
      const order = await this.prisma.$transaction(
        async (tx) => {
          return orderProduct(productId, quantity, userId, tx, this.redis);
        },
        { timeout: 15000 },
      );

      // call the payment provider with card details
      const status = await this.paymentService.chargeCard(
        cardDetails.cardNumber,
        cardDetails.cvc,
        cardDetails.expireDate,
        order.totalAmount,
        order.id,
      );

      // status can be 'PENDING', 'FAILED' or 'PAID' we return the stock if 'FAILED' and then set the status of order accordingly.
      const updatedOrder = await this.prisma.$transaction(
        async (tx) => {
          if (status == 'FAILED') {
            await tx.product.update({
              where: {
                id: productId,
              },
              data: {
                quantity: {
                  increment: quantity,
                },
              },
            });
            await this.redis.incrby(stockKey, quantity);
            await this.notifyWaiters(productId, tx);
          }
          return await tx.order.update({
            where: {
              id: order.id,
            },
            data: {
              status: status,
            },
          });
        },
        { timeout: 15000 },
      );

      // now we finally set the final value in the key for other polling requests.
      await this.redis.set(key, JSON.stringify(updatedOrder), 'EX', 10);
      return updatedOrder;
    } catch (e) {
      throw e;
    } finally {
      // on any case of error or success, we stop the watchdog renewal.
      clearInterval(intervalId);
    }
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
  async pollForQuantity(key: string) {
    const waitMS = 500; // poll every 500ms
    let maxRetries = 10; // poll for a max of 10 retries, which means for 5 seconds.

    while (maxRetries > 0) {
      const data = await this.redis.get(key);
      if (data && data !== '-1') return JSON.parse(data);
      await this.sleep(waitMS);
      maxRetries--;
    }
    throw new BadRequestException(
      'Unable to fetch quantity, please try again.',
    );
  }

  async notifyWaiters(productId: string, tx: Prisma.TransactionClient) {
    const product = await tx.product.findUnique({
      where: {
        id: productId,
      },
      select: {
        quantity: true,
      },
    });
    if (!product) return;

    let waitingUsers = (
      await tx.notifyRequest.findMany({
        where: {
          productId,
          quantity: {
            lte: product.quantity,
          },
        },
        include: {
          user: {
            select: {
              name: true,
              email: true,
            },
          },
          product: {
            select: {
              name: true,
            },
          },
        },
      })
    ).map((notification) => {
      return {
        name: 'notify-email',
        data: notification,
      };
    });
    await this.emailQueue.addBulk(waitingUsers);
    await tx.notifyRequest.deleteMany({
      where: {
        productId,
        quantity: {
          lte: product.quantity,
        },
      },
    });
  }
}
