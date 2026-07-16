import { Module } from '@nestjs/common';
import { OrderController } from './order.controller';
import { OrderService } from './order.service';
import { PaymentModule } from '../payment/payment.module';
import { GuardModule } from '../common/guards/guard.module';
import { BullModule } from '@nestjs/bullmq';
import { cleanupWorker } from './workers/cleanup.worker';
import { PaymentWorker } from './workers/payment.worker';
import { SyncWorker } from './workers/sync.worker';

@Module({
  imports: [
    PaymentModule,
    GuardModule,
    BullModule.registerQueue({ name: 'order-cleanup' }),
    BullModule.registerQueue({ name: 'email' }),
    BullModule.registerQueue({ name: 'payment' }),
    BullModule.registerQueue({ name: 'sync-queue' }),
  ],
  controllers: [OrderController],
  providers: [OrderService, cleanupWorker, PaymentWorker, SyncWorker],
})
export class OrderModule {}
