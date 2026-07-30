import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { SandboxController } from './sandbox.controller';
import { SandboxService } from './sandbox.service';
import { TokenModule } from '../common/token/token.module';
import { ProductModule } from '../product/product.module';

@Module({
  imports: [
    // TokenModule for minting buyer access tokens, ProductModule to create the
    // drop through the real, validated addProduct path.
    TokenModule,
    ProductModule,
    // Read-only: the snapshot reports payment-queue depth.
    BullModule.registerQueue({ name: 'payment' }),
  ],
  controllers: [SandboxController],
  providers: [SandboxService],
})
export class SandboxModule {}
