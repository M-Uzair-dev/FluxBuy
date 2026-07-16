import { Injectable, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit {
  constructor(private readonly configService: ConfigService) {
    const adapter = new PrismaPg({
      host: configService.get('PG_HOST') || 'localhost',
      port: configService.get('PG_PORT') || 5433,
      user: configService.get('PG_USER') || 'postgres',
      password: configService.get('PG_PASSWORD') || 'admin',
      database: configService.get('PG_DATABASE') || 'fluxbuy',
      max: 10,
    });
    super({ adapter });
  }

  onModuleInit() {
    this.$connect();
  }
}
