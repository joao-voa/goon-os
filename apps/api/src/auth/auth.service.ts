import { Injectable, UnauthorizedException, BadRequestException, HttpException, HttpStatus } from '@nestjs/common'
import { JwtService } from '@nestjs/jwt'
import * as bcrypt from 'bcryptjs'
import { PrismaService } from '../prisma/prisma.service'

@Injectable()
export class AuthService {
  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
  ) {}

  // Trava contra força bruta, contando as tentativas que a auditoria já grava (POST /api/auth/login, 401 = senha errada):
  // 5 erros no mesmo e-mail em 15 min (desde o último acerto) ou 20 erros do mesmo IP em 15 min bloqueiam por 15 min.
  static readonly LOCK_WINDOW_MS = 15 * 60 * 1000
  static readonly MAX_FAILS_EMAIL = 5
  static readonly MAX_FAILS_IP = 20

  private async assertNotLocked(email: string, ip: string | null) {
    const since = new Date(Date.now() - AuthService.LOCK_WINDOW_MS)
    const path = '/api/auth/login'
    const lastOk = await this.prisma.auditLog.findFirst({ where: { path, userEmail: { equals: email, mode: 'insensitive' }, statusCode: { lt: 300 } }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } })
    const from = lastOk && lastOk.createdAt > since ? lastOk.createdAt : since
    const [byEmail, byIp] = await Promise.all([
      this.prisma.auditLog.count({ where: { path, userEmail: { equals: email, mode: 'insensitive' }, statusCode: 401, createdAt: { gt: from } } }),
      ip ? this.prisma.auditLog.count({ where: { path, ip, statusCode: 401, createdAt: { gt: since } } }) : Promise.resolve(0),
    ])
    if (byEmail >= AuthService.MAX_FAILS_EMAIL || byIp >= AuthService.MAX_FAILS_IP) {
      throw new HttpException('Muitas tentativas de login. Espere 15 minutos e tente de novo.', HttpStatus.TOO_MANY_REQUESTS)
    }
  }

  async login(rawEmail: string, password: string, ip: string | null = null) {
    const email = rawEmail.trim().toLowerCase()
    await this.assertNotLocked(email, ip)
    const user = await this.prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' } } })
    if (!user) throw new UnauthorizedException('Credenciais inválidas')

    const valid = await bcrypt.compare(password, user.password)
    if (!valid) throw new UnauthorizedException('Credenciais inválidas')
    // usuário desativado não entra
    if (!user.isActive) throw new UnauthorizedException('Credenciais inválidas')

    const payload = { sub: user.id, email: user.email, role: user.role }
    return {
      access_token: this.jwt.sign(payload),
      refresh_token: this.jwt.sign(payload, { expiresIn: '30d' }),
      user: {
        id: user.id, name: user.name, email: user.email, role: user.role,
        allowedModules: user.allowedModules, mustChangePassword: user.mustChangePassword,
      },
    }
  }

  async getProfile(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } })
    if (!user) throw new UnauthorizedException()
    return {
      id: user.id, name: user.name, email: user.email, role: user.role,
      allowedModules: user.allowedModules, mustChangePassword: user.mustChangePassword,
    }
  }

  async changePassword(userId: string, newPassword: string) {
    if (!newPassword || newPassword.length < 6) {
      throw new BadRequestException('Senha deve ter no minimo 6 caracteres')
    }
    const hashed = await bcrypt.hash(newPassword, 10)
    await this.prisma.user.update({
      where: { id: userId },
      data: { password: hashed, mustChangePassword: false },
    })
    return { success: true }
  }
}
