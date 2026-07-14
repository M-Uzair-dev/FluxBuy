import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Request,
  Res,
  UseGuards,
} from '@nestjs/common';
import { LoginDto } from './dto/login.dto';
import { AuthService } from './auth.service';
import { SignupDto } from './dto/signup.dto';
import { VerifyEmailDto } from './dto/verifyEmail.dto';
import { ForgotPasswordDto } from './dto/forgotPassword.dto';
import { ResetPasswordDto } from './dto/resetPassword.dto';
import { ResetPasswordQueryDto } from './dto/resetPasswordQuery.dto';
import { RefreshDto } from './dto/refresh.dto';
import { GoogleAuthGuard } from '../common/guards/google.guard';
import { getTokensDto } from './dto/getTokens.dto';
import type { Response } from 'express';
import { RateLimit } from '../common/decorators/rate-limit.decorator';

@RateLimit(10, 1000 * 60 * 10)
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('/login')
  login(@Body() data: LoginDto) {
    return this.authService.localLogin(data.email, data.password);
  }

  @Post('/signup')
  signup(@Body() data: SignupDto) {
    return this.authService.localSignup(data.name, data.email, data.password);
  }

  @Get('/verifyEmail')
  verifyEmail(@Query() data: VerifyEmailDto) {
    return this.authService.verifyEmail(data.token);
  }

  @RateLimit(1, 1000 * 60 * 5) // 1 per 5 minutes
  @Post('/forgot-password')
  forgotPassword(@Query() data: ForgotPasswordDto) {
    return this.authService.forgotPassword(data.email);
  }
  @Post('/resetPassword')
  resetPassword(
    @Body() data: ResetPasswordDto,
    @Query() queryData: ResetPasswordQueryDto,
  ) {
    return this.authService.resetPassword(queryData.token, data.newPassword);
  }
  @Post('/rotate')
  rotateTokens(@Body() data: RefreshDto) {
    return this.authService.refreshTokens(data.refreshToken);
  }
  @Get('google')
  @UseGuards(GoogleAuthGuard)
  googleLogin() {}

  @Get('google/callback')
  @UseGuards(GoogleAuthGuard)
  async googleCallback(@Request() req: any, @Res() res: Response) {
    const redirectUri = await this.authService.googleLogin(req.user);
    res.redirect(redirectUri);
  }
  @Get('/tokens/:uid')
  getTokens(@Param() data: getTokensDto) {
    return this.authService.getTokens(data.uid);
  }
}
