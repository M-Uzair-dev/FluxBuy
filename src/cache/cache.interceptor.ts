import {
  CallHandler,
  ExecutionContext,
  Inject,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import Redis from 'ioredis';
import { Observable, of, tap, timeout } from 'rxjs';

const deletionLua = `if redis.call("get", KEYS[1]) == ARGV[1] then
                                return redis.call("del", KEYS[1])
                            else
                                return 0
                            end
                            `;
const extendLua = `if redis.call("get", KEYS[1]) == ARGV[1] then
                                return redis.call("expire", KEYS[1], ARGV[2])
                            else
                                return 0
                            end
                            `;

const staleTTL = 1000 * 60 * 10; // stale at 10 minutes
const expireTTLSeconds = 60 * 15; // deletes at 15 minutes ttl

@Injectable()
export class CacheInterceptor implements NestInterceptor {
  constructor(@Inject('REDIS_CLIENT') private readonly redis: Redis) {}
  async intercept(
    context: ExecutionContext,
    next: CallHandler<any>,
  ): Promise<Observable<any>> {
    try {
      // initialize the things we need
      const req = context.switchToHttp().getRequest();
      const queryParams = req.query;
      const param = Object.values(req.params).sort();

      // get module name, and request path. module name for invalidating certain keys on edit
      const moduleName = context.getClass().name;
      const requestPath = req.path;

      let cacheKey = moduleName + ':' + requestPath + ':' + (param[0] || '');

      // get keys from qury parameter, and sort them. then build cache key
      const keys = Object.keys(queryParams).sort();
      keys.forEach((key: string) => {
        cacheKey = cacheKey + `|${key}:${queryParams[key]}`;
      });

      // get existing cache

      let existingCache = await this.redis.get(cacheKey).then((data) => {
        if (data) return JSON.parse(data);
        return undefined;
      });
      let StaleLockUUID: string | null;
      // check if cache exists
      if (existingCache) {
        if (new Date(existingCache.staleAt) < new Date()) {
          // get staleness lock
          StaleLockUUID = randomUUID();
          // get lock
          const lock = await this.redis.set(
            'stale-lock' + cacheKey,
            StaleLockUUID,
            'EX',
            1,
            'NX',
          );

          const intervalId = setInterval(() => {
            this.redis.eval(
              extendLua,
              1,
              'stale-lock' + cacheKey,
              StaleLockUUID as string,
              2.5,
            );
          }, 250);

          if (lock) {
            next
              .handle()
              .pipe(
                timeout(10000),
                tap({
                  next: (response) => {
                    try {
                      const staleAtDate = new Date(Date.now() + staleTTL);
                      this.redis.set(
                        cacheKey,
                        JSON.stringify({
                          staleAt: staleAtDate,
                          data: response,
                        }),
                        'EX',
                        expireTTLSeconds,
                      );
                      clearInterval(intervalId);
                      this.redis.eval(
                        deletionLua,
                        1,
                        'stale-lock' + cacheKey,
                        StaleLockUUID as string,
                      );
                    } catch (e) {
                      console.error('Failed to build cache: ', e);
                    }
                  },
                  error: (err) => {
                    try {
                      console.error('Failed to build cache: ', err);
                      clearInterval(intervalId);
                      this.redis.eval(
                        deletionLua,
                        1,
                        'stale-lock' + cacheKey,
                        StaleLockUUID as string,
                      );
                    } catch (e) {
                      console.error('Failed to build cache: ', e);
                    }
                  },
                }),
              )
              .subscribe();
          }
        }
        return of(existingCache.data);
      }

      // cache is expired, so we acquire lock and wait with exponential backoff if its taken

      // get UUID
      const LockUUID = randomUUID();
      // get lock
      const lock = await this.redis.set(
        'lock' + cacheKey,
        LockUUID,
        'EX',
        4,
        'NX',
      );
      let intervalId;
      if (lock) {
        intervalId = setInterval(() => {
          this.redis.eval(
            extendLua,
            1,
            'lock' + cacheKey,
            LockUUID as string,
            2.5,
          );
        }, 250);
      }

      if (!lock) {
        // lock is already taken, so we wait waiting exponentially

        let retries = 6;
        let baseTime = 100; // wait 100 miliSeconds in the first request
        const exponentiationFactor = 2; // 100, 200, 400, 800, 1600, 3200 miliseconds
        const buffer = 100; // buffer time to make each request a little apart
        while (retries > 0) {
          const cache = await this.redis.get(cacheKey);
          if (cache) {
            return of(JSON.parse(cache).data);
          }
          await new Promise((resolve) => {
            setTimeout(resolve, baseTime + Math.random() * buffer);
          });
          retries--;
          baseTime *= exponentiationFactor;
        }
      }

      // after we retried and got no response, we fail open

      return next.handle().pipe(
        timeout(10000),
        tap({
          next: async (response) => {
            try {
              const staleAtDate = new Date(Date.now() + staleTTL);
              this.redis.set(
                cacheKey,
                JSON.stringify({
                  staleAt: staleAtDate,
                  data: response,
                }),
                'EX',
                expireTTLSeconds,
              );
              if (intervalId) clearInterval(intervalId);
              await this.redis.eval(
                deletionLua,
                1,
                'lock' + cacheKey,
                LockUUID,
              );
            } catch (e) {
              console.error('Failed to build cache.', e);
            }
          },
          error: async (err) => {
            try {
              console.error('Failed to build cache.', err);
              if (intervalId) clearInterval(intervalId);
              await this.redis.eval(
                deletionLua,
                1,
                'lock' + cacheKey,
                LockUUID,
              );
            } catch (e) {
              console.error('Failed to build cache.', e);
            }
          },
        }),
      );
    } catch (e) {
      return next.handle();
    }
  }
}
