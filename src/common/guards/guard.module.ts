import { Module } from '@nestjs/common';
import { TokenModule } from '../token/token.module';
import { JwtGuard } from './jwt.guard';
import { GoogleAuthGuard } from './google.guard';
import { RateLimitGuard } from './rateLimit.guard';

@Module({
  imports: [TokenModule],
  providers: [JwtGuard, GoogleAuthGuard, RateLimitGuard],
  exports: [JwtGuard, TokenModule, GoogleAuthGuard, RateLimitGuard],
})
export class GuardModule {}
