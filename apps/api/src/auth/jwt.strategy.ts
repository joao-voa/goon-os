import { Injectable } from '@nestjs/common'
import { PassportStrategy } from '@nestjs/passport'
import { ExtractJwt, Strategy } from 'passport-jwt'
import { ConfigService } from '@nestjs/config'
import { UnauthorizedException } from '@nestjs/common'
import { PrismaService } from '../prisma/prisma.service'

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(config: ConfigService, private prisma: PrismaService) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: config.get('JWT_SECRET', 'goon-os-jwt-secret'),
    })
  }

  async validate(payload: { sub: string; email: string; role: string }) {
    // usuário desativado perde o acesso na hora, mesmo com token ainda válido
    const u = await this.prisma.user.findUnique({ where: { id: payload.sub }, select: { isActive: true } })
    if (!u?.isActive) throw new UnauthorizedException()
    return { id: payload.sub, email: payload.email, role: payload.role }
  }
}
