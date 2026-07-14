import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import { JwtGuard } from '../common/guards/jwt.guard';
import CurrentUserId from '../common/decorators/currentUser.decorator';
import { OrderDto } from './dto/order.dto';
import { OrderService } from './order.service';

@Controller('order')
export class OrderController {
  constructor(private readonly orderService: OrderService) {}
  @UseGuards(JwtGuard)
  @Post('/')
  orderProduct(@CurrentUserId() id: string, @Body() data: OrderDto) {
    return this.orderService.placeOrder(
      id,
      data.productId,
      data.quantity,
      data.cardDetails,
      data.idempotencyKey,
    );
  }
}
