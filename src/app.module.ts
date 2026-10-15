import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AuthModule } from './auth/auth.module';
import { UserModule } from './user/user.module';
import { PrismaModule } from './common/prisma/prisma.module';
import { ConfigModule } from '@nestjs/config';
import { RedisModule } from './common/redis/redis.module';
import { BullModule } from '@nestjs/bullmq';
import { EmailWorkerModule } from './common/workers/emailWorkers/email.module';
import { BullBoardModule } from '@bull-board/nestjs';
import { ExpressAdapter } from '@bull-board/express';
import { ScheduleModule } from '@nestjs/schedule';
import { APP_GUARD } from '@nestjs/core';
import { ProductModule } from './product/product.module';
import { OrderModule } from './order/order.module';
import { GuardModule } from './common/guards/guard.module';
import { RateLimitGuard } from './common/guards/rateLimit.guard';
import { SandboxModule } from './sandbox/sandbox.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
    }),
    RedisModule,
    BullModule.forRoot({
      connection: {
        host: process.env.REDIS_HOST || 'localhost',
        port: Number(process.env.REDIS_PORT) || 6379,
        tls: process.env.REDIS_TLS === 'true' ? {} : undefined,
      },
    }),

    EmailWorkerModule,
    PrismaModule,
    AuthModule,
    UserModule,
    BullBoardModule.forRoot({
      route: '/queues',
      adapter: ExpressAdapter,
    }),
    ScheduleModule.forRoot(),
    ProductModule,
    OrderModule,
    GuardModule,
    // Sandbox/load-testing routes. Read at class-definition time, which is safe
    // because ConfigModule.forRoot() above has already run and loaded .env into
    // process.env — the array is evaluated top to bottom. When the flag isn't
    // 'true' the module is never imported, so /sandbox/* simply doesn't exist.
    ...(process.env.SANDBOX_ENABLED === 'true' ? [SandboxModule] : []),
  ],
  controllers: [AppController],
  providers: [
    AppService,
    {
      provide: APP_GUARD,
      useClass: RateLimitGuard,
    },
  ],
})
export class AppModule {}
