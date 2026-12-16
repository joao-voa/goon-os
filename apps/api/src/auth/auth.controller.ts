import { Controller, Post, Get, Body, UseGuards, Request } from '@nestjs/common'
import { AuthService } from './auth.service'
import { JwtAuthGuard } from './jwt-auth.guard'
import { IsEmail, MinLength } from 'class-validator'

class LoginDto {
  @IsEmail()
  email: string

  @MinLength(4)
  password: string
}

@Controller('api/auth')
export class AuthController {
  constructor(private authService: AuthService) {}

  @Post('login')
  login(@Body() dto: LoginDto, @Request() req: any) {
    const ip = (req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].trim() || null
    return this.authService.login(dto.email, dto.password, ip)
  }

  @UseGuards(JwtAuthGuard)
  @Get('me')
  getProfile(@Request() req: any) {
    return this.authService.getProfile(req.user.id)
  }

  @UseGuards(JwtAuthGuard)
  @Post('change-password')
  changePassword(@Request() req: any, @Body() dto: { newPassword: string }) {
    return this.authService.changePassword(req.user.id, dto.newPassword)
  }
}
