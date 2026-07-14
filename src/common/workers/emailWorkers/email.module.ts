import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { EmailProcessor } from './email.processor';
import { EmailModule } from '../../email/email.module';

@Module({
  imports: [BullModule.registerQueue({ name: 'email' }), EmailModule],
  providers: [EmailProcessor],
})
export class EmailWorkerModule {}
