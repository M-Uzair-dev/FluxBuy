import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import Redis from 'ioredis';
import { PrismaService } from '../../common/prisma/prisma.service';

const REDIS_CLONE_SET_LUA = `
    local members = redis.call('SMEMBERS', KEYS[1])
    if #members > 0 then
        redis.call('SADD', KEYS[2], unpack(members))
        redis.call('DEL', KEYS[1])
        return members 
    else
        return {}  
    end
`;

@Processor('sync-queue')
export class SyncWorker extends WorkerHost {
  constructor(
    @InjectQueue('sync-queue') private readonly queue: Queue,
    @Inject('REDIS_CLIENT') private readonly redis: Redis,
    private readonly prisma: PrismaService,
  ) {
    super();
  }

  onModuleInit() {
    this.queue.add(
      'sync-job',
      {},
      {
        repeat: {
          every: 1000 * 60, // run the worker every 1 minute
        },
      },
    );
  }

  async process(job: Job, token?: string): Promise<any> {
    try {
      const existingSet = await this.redis.smembers('temp:products:stock');

      const productIds = (await this.redis.eval(
        REDIS_CLONE_SET_LUA,
        2,
        'sync:products:stock',
        'temp:products:stock',
      )) as string[];
      await Promise.all([
        this.syncProducts(existingSet),
        this.syncProducts(productIds),
      ]);
      return await this.redis.del('temp:products:stock');
    } catch (e) {
      console.log('Error syncing products: ', e);
    }
  }

  async syncProducts(Ids: string[]) {
    if (Ids && Ids.length > 0) {
      return Promise.all(
        Ids.map((productId) => {
          return this.syncProduct(productId);
        }),
      );
    }
  }
  async syncProduct(productId) {
    const stock = await this.redis.get('stock:' + productId);
    if (stock) {
      await this.prisma.product.update({
        where: {
          id: productId,
        },
        data: {
          quantity: Number(stock),
        },
      });
    }
  }
}
