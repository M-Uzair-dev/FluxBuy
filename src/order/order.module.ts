import { Module } from '@nestjs/common';
import { OrderController } from './order.controller';
import { OrderService } from './order.service';
import { PaymentModule } from '../payment/payment.module';
import { GuardModule } from '../common/guards/guard.module';
import { BullModule } from '@nestjs/bullmq';
import { cleanupWorker } from './cleanupWorker';

@Module({
  imports: [
    PaymentModule,
    GuardModule,
    BullModule.registerQueue({
      name: 'order-cleanup',
    }),
    BullModule.registerQueue({ name: 'email' }),
    BullModule.registerQueue({ name: 'payment' }),
  ],
  controllers: [OrderController],
  providers: [OrderService, cleanupWorker],
})
export class OrderModule {}
