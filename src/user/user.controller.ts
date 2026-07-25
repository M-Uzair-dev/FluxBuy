import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Patch,
  UseGuards,
} from '@nestjs/common';
import { JwtGuard } from '../common/guards/jwt.guard';
import CurrentUserId from '../common/decorators/currentUser.decorator';
import { UserService } from './user.service';
import { EditUserDto } from './dto/editUser.dto';

@Controller('user')
export class UserController {
  constructor(private readonly userService: UserService) {}
  @UseGuards(JwtGuard)
  @Get('/me')
  async getMe(@CurrentUserId() id: string) {
    const user = await this.userService.getUserFromId(id);
    if (!user) throw new NotFoundException('User Not Found!');
    return user;
  }

  @UseGuards(JwtGuard)
  @Patch('/me')
  editMe(@CurrentUserId() id: string, @Body() data: EditUserDto) {
    return this.userService.updateUser(id, data.name, data.bio, data.pfp);
  }
}
