import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job, Queue } from 'bullmq';
import { PrismaService } from '../../common/prisma/prisma.service';
import { Inject } from '@nestjs/common';
import Redis from 'ioredis';

const REDIS_INCREMENT_LUA = `
  if redis.call("EXISTS", KEYS[1]) == 1 then
    return redis.call("INCRBY", KEYS[1], ARGV[1])
  else
    return nil
  end
`;

@Processor('order-cleanup')
export class cleanupWorker extends WorkerHost {
  constructor(
    @InjectQueue('order-cleanup') private readonly cleanupQueue: Queue,
    private readonly prisma: PrismaService,
    @Inject('REDIS_CLIENT') private readonly redis: Redis,
  ) {
    super();
  }

  onModuleInit() {
    this.cleanupQueue.add(
      'cleanup-job',
      {},
      {
        repeat: {
          every: 1000 * 10, // run the worker every 10 seconds
        },
      },
    );
  }
  async process(job: Job, token?: string): Promise<any> {
    const orders = await this.prisma.order.findMany({
      where: {
        status: 'PENDING',
        createdAt: {
          lt: new Date(Date.now() - 60000),
        },
      },
      include: {
        product: {
          select: {
            id: true,
          },
        },
        payment: {
          select: { status: true, id: true },
        },
      },
    });

    console.log('Cleaning up ', orders.length, ' orders.');

    let failedOrders: string[] = [];
    let paidOrders: string[] = [];
    let failedPayments: any[] = [];
    let quantities = {};

    await Promise.all(
      orders.map(async (order) => {
        if (order.payment?.status == 'PAID') {
          paidOrders.push(order.id);
        } else {
          failedOrders.push(order.id);
          if (order.payment) {
            failedPayments.push(order.payment.id);
          }
          const redisKey = 'stock:' + order.product.id;
          quantities[redisKey] = (quantities[redisKey] ?? 0) + order.quantity;
        }
      }),
    );
    await this.prisma.$transaction(async (tx) => {
      await tx.order.updateMany({
        where: {
          id: {
            in: failedOrders,
          },
        },
        data: {
          status: 'FAILED',
        },
      });
      await tx.order.updateMany({
        where: {
          id: {
            in: paidOrders,
          },
        },
        data: {
          status: 'PAID',
        },
      });
      await tx.payment.updateMany({
        where: {
          id: {
            in: failedPayments,
          },
        },
        data: {
          status: 'FAILED',
        },
      });
    });
    let keys = Object.keys(quantities);

    if (keys.length > 0) {
      const pipeline = this.redis.pipeline();
      keys.map(async (key) => {
        pipeline.eval(REDIS_INCREMENT_LUA, 1, key, quantities[key]);
      });
      await pipeline.exec();
    }
  }
}
