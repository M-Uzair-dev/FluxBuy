import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { JwtGuard } from '../common/guards/jwt.guard';
import CurrentUserId from '../common/decorators/currentUser.decorator';
import { OrderDto } from './dto/order.dto';
import { GetOrdersDto } from './dto/getOrders.dto';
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

  @UseGuards(JwtGuard)
  @Get('/')
  getOrders(@CurrentUserId() id: string, @Query() data: GetOrdersDto) {
    return this.orderService.getOrders(id, data.page, data.pageSize);
  }

  @UseGuards(JwtGuard)
  @Get('/:id')
  getOrder(@CurrentUserId() userId: string, @Param('id') id: string) {
    return this.orderService.getOrderById(userId, id);
  }
}
