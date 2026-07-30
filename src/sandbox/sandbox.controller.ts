import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { SandboxService } from './sandbox.service';
import { SnapshotQueryDto } from './dto/snapshot.dto';
import { CreateBuyersDto } from './dto/createBuyers.dto';
import { CreateDropDto } from './dto/createDrop.dto';

/**
 * Deliberately unauthenticated. The SANDBOX_ENABLED env flag is the gate — when
 * it isn't 'true', SandboxModule is never imported and these routes don't exist.
 *
 * If RateLimitGuard is ever un-short-circuited, this controller needs a generous
 * @RateLimit override: the default is 10 requests/60s keyed on req.ip for
 * unauthenticated callers, which would 429 the dashboard's 1s poll within ten
 * seconds.
 */
@Controller('sandbox')
export class SandboxController {
  constructor(private readonly sandboxService: SandboxService) {}

  @Get('snapshot')
  snapshot(@Query() data: SnapshotQueryDto) {
    return this.sandboxService.snapshot(data.productId, data.since);
  }

  @Post('buyers')
  createBuyers(@Body() data: CreateBuyersDto) {
    return this.sandboxService.createBuyers(data.count);
  }

  @Post('drop')
  createDrop(@Body() data: CreateDropDto) {
    return this.sandboxService.createDrop(
      data.stock,
      data.name,
      data.price,
      data.armSeconds,
    );
  }
}
