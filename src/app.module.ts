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
  ],
  controllers: [AppController],
  providers: [
    AppService,
    // Rate limiter temporarily disabled for load testing (single-IP test traffic
    // can't simulate distinct clients). Re-enable before merging/deploying.
    // {
    //   provide: APP_GUARD,
    //   useClass: RateLimitGuard,
    // },
  ],
})
export class AppModule {}
