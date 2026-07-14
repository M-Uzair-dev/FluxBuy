import { SetMetadata } from '@nestjs/common';

export const RATE_LIMIT_KEY = 'rateLimit';

export const RateLimit = (limit: number, windowMs: number) => {
  return SetMetadata(RATE_LIMIT_KEY, { limit, windowMs });
};
