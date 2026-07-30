import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
} from '@nestjs/common';
import { Request } from 'express';
import { TokenService } from '../token/token.service';
import Redis from 'ioredis';
import { randomUUID } from 'crypto';
import { Reflector } from '@nestjs/core';
import { RATE_LIMIT_KEY } from '../decorators/rate-limit.decorator';
import { Observable } from 'rxjs';

const RATE_LIMIT_LUA = `
        redis.call("ZREMRANGEBYSCORE", KEYS[1], "-inf", ARGV[1])
        redis.call("ZADD", KEYS[1], ARGV[2] , ARGV[3])
        redis.call("PEXPIRE", KEYS[1], ARGV[4])
        return redis.call("ZCARD", KEYS[1])
`;

const DEFAULT_WINDOW_MS = 1000 * 60;
const DEFAULT_LIMIT = 10;

@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    private readonly tokenService: TokenService,
    @Inject('REDIS_CLIENT') private readonly redis: Redis,
    private readonly reflector: Reflector,
  ) {}

  canActivate(
    context: ExecutionContext,
  ): boolean | Promise<boolean> | Observable<boolean> {
    // Rate limiting disabled for load testing.
    // Delete this guard or uncomment the code below to enable rate limiting.
    return true;
  }
  // async canActivate(context: ExecutionContext): Promise<boolean> {
  //   const req: Request = context.switchToHttp().getRequest();
  //   let data: {
  //     limit: number;
  //     windowMs: number;
  //   } | null = await this.reflector.getAllAndOverride(RATE_LIMIT_KEY, [
  //     context.getHandler(),
  //     context.getClass(),
  //   ]);
  //   if (!data) {
  //     data = {
  //       windowMs: DEFAULT_WINDOW_MS,
  //       limit: DEFAULT_LIMIT,
  //     };
  //   }
  //   const token = req.headers.authorization?.split(' ')[1];
  //   let userId;
  //   if (token) {
  //     try {
  //       const payload = await this.tokenService.verifyJwt(token);
  //       if (payload.type == 'access') {
  //         userId = payload.sub;
  //       }
  //     } catch (e) {}
  //   }
  //   const key = 'rate-limit:' + (userId ? userId : req.ip);
  //   const requests = (await this.redis.eval(
  //     RATE_LIMIT_LUA,
  //     1,
  //     key,
  //     Date.now() - data.windowMs,
  //     Date.now(),
  //     randomUUID(),
  //     data.windowMs,
  //   )) as number;
  //   if (requests > data.limit)
  //     throw new HttpException(
  //       'Too many requests',
  //       HttpStatus.TOO_MANY_REQUESTS,
  //     );
  //   return true;
  // }
}
