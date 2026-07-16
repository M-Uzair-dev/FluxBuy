import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import Redis from 'ioredis';
import { PrismaService } from '../../common/prisma/prisma.service';
import { PaymentService } from '../../payment/payment.service';
import { Prisma } from '@prisma/client';

@Processor('payment', {
  concurrency: 10,
})
export class PaymentWorker extends WorkerHost {
  constructor(
    @Inject('REDIS_CLIENT') private readonly redis: Redis,
    private readonly prisma: PrismaService,
    private readonly paymentService: PaymentService,
    @InjectQueue('email') private readonly emailQueue: Queue,
  ) {
    super();
  }
  process(job: Job) {
    return this.callPayment(job.data);
  }

  async callPayment(data: {
    cardDetails: {
      cardNumber: string;
      cvc: number;
      expireDate: Date;
    };
    order: {
      totalAmount: number;
      id: string;
      productId: string;
      quantity: number;
    };
    stockKey: string;
    key: string;
  }) {
    const status = await this.paymentService.chargeCard(
      data.cardDetails.cardNumber,
      data.cardDetails.cvc,
      data.cardDetails.expireDate,
      data.order.totalAmount,
      data.order.id,
    );

    // status can be 'PENDING', 'FAILED' or 'PAID' we return the stock if 'FAILED' and then set the status of order accordingly.
    const updatedOrder = await this.prisma.$transaction(
      async (tx) => {
        if (status == 'FAILED') {
          await tx.product.update({
            where: {
              id: data.order.productId,
            },
            data: {
              quantity: {
                increment: data.order.quantity,
              },
            },
          });
          await this.redis.incrby(data.stockKey, data.order.quantity);
          await this.notifyWaiters(data.order.productId, tx);
        }
        return await tx.order.update({
          where: {
            id: data.order.id,
          },
          data: {
            status: status,
          },
        });
      },
      { timeout: 15000 },
    );

    // now we finally set the final value in the key for other polling requests.
    await this.redis.set(data.key, JSON.stringify(updatedOrder), 'EX', 10);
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
