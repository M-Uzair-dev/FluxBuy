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

async function orderProduct(
  productId: string,
  quantity: number,
  userId: string,
  tx: Prisma.TransactionClient,
  prisma: PrismaClient,
) {
  let product;
  try {
    product = await tx.product.update({
      where: {
        id: productId,
        quantity: {
          gte: quantity,
        },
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
    if (e.code === 'P2025') {
      const existing = await tx.product.findFirst({
        where: {
          id: productId,
        },
      });
      if (!existing) throw new NotFoundException('Product has been deleted.');
      if (existing.dropTime > new Date())
        throw new BadRequestException('The product has not dropped yet.');

      await prisma.notifyRequest.upsert({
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

      // make sure this user doesnt already has a pending roder in progress.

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

      // reserver the product stock, and create the order record
      const order = await this.prisma.$transaction(async (tx) => {
        return orderProduct(productId, quantity, userId, tx, this.prisma);
      });

      // call the payment provider with card details
      const status = await this.paymentService.chargeCard(
        cardDetails.cardNumber,
        cardDetails.cvc,
        cardDetails.expireDate,
        order.totalAmount,
        order.id,
      );

      // status can be 'PENDING', 'FAILED' or 'PAID' we return the stock if 'FAILED' and then set the status of order accordingly.
      const updatedOrder = await this.prisma.$transaction(async (tx) => {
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
      });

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
