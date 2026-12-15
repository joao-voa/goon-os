import { Controller, Get, Headers, Query, UnauthorizedException } from '@nestjs/common'
import { timingSafeEqual } from 'crypto'
import { PrismaService } from '../../prisma/prisma.service'
import { CrmService } from '../crm/crm.service'
import { CashflowService } from '../cashflow/cashflow.service'
import { OnboardingService } from '../onboarding/onboarding.service'
import { STANDBY_FROZEN_PAYMENT } from '../../shared/constants'
import { GPT_OPENAPI } from './openapi'

/**
 * Leitura do GOON OS para um GPT personalizado (ChatGPT, Actions). Sem login de usuário:
 * header `X-API-Key` = GPT_API_KEY (Vercel). Só GET, nada altera dados. Sem CPF, CNPJ,
 * e-mail ou telefone nas respostas. Sem a variável, tudo responde 401.
 */
@Controller('api/gpt')
export class GptController {
  constructor(
    private prisma: PrismaService,
    private crm: CrmService,
    private cashflow: CashflowService,
    private onboarding: OnboardingService,
  ) {}

  private auth(key?: string) {
    const secret = process.env.GPT_API_KEY
    const got = key?.trim() ?? ''
    if (!secret || got.length !== secret.length || !timingSafeEqual(Buffer.from(got), Buffer.from(secret))) throw new UnauthorizedException()
  }

  /** Especificação OpenAPI (pública: é só a descrição dos endpoints). */
  @Get('openapi.json')
  openapi() {
    return GPT_OPENAPI
  }

  private static ym(v?: string) {
    const m = v?.match(/^(\d{4})-(\d{2})$/)
    const now = new Date()
    const y = m ? +m[1] : now.getUTCFullYear(), mo = m ? +m[2] - 1 : now.getUTCMonth()
    return { start: new Date(Date.UTC(y, mo, 1)), end: new Date(Date.UTC(y, mo + 1, 1)), label: `${y}-${String(mo + 1).padStart(2, '0')}` }
  }
  private static day = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null)
  // lead às vezes digita o e-mail no campo de nome: nunca sai contato
  private static mask = (t: string | null | undefined) => (t ? t.replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '(e-mail oculto)') : t ?? null)
  // mesmo corte das telas: repasse do Giulliano (MENTORIA) não é saída do caixa da GOON
  private static NOT_GIU = { NOT: { AND: [{ category: 'MENTORIA' }, { description: { contains: 'Giulliano' } }] } }

  @Get('resumo')
  async resumo(@Headers('x-api-key') key: string, @Query('mes') mes?: string) {
    this.auth(key)
    const { start, end, label } = GptController.ym(mes)
    const today = new Date(); today.setUTCHours(0, 0, 0, 0)
    const base = { inCarteira: false, NOT: STANDBY_FROZEN_PAYMENT }
    const G = GptController.NOT_GIU
    const [recebido, aReceber, saidasPagas, saidasAbertas, vendas, saldo, caixa] = await Promise.all([
      this.prisma.payment.aggregate({ where: { status: 'PAID', paidAt: { gte: start, lt: end } }, _sum: { value: true }, _count: true }),
      this.prisma.payment.aggregate({ where: { ...base, status: { in: ['PENDING', 'SCHEDULED', 'OVERDUE'] }, dueDate: { gte: start, lt: end } }, _sum: { value: true }, _count: true }),
      this.prisma.expense.aggregate({ where: { ...G, status: 'PAGO', dueDate: { gte: start, lt: end } }, _sum: { value: true }, _count: true }),
      this.prisma.expense.aggregate({ where: { ...G, status: { not: 'PAGO' }, dueDate: { gte: start, lt: end } }, _sum: { value: true }, _count: true }),
      this.prisma.clientPlan.aggregate({ where: { startDate: { gte: start, lt: end }, status: { not: 'CANCELLED' }, client: { leadStage: { notIn: ['RECUPERAR', 'PERDIDO'] } } }, _sum: { value: true }, _count: true }),
      this.prisma.cashBalance.findFirst({ orderBy: [{ date: 'desc' }, { createdAt: 'desc' }] }),
      // atrasados com o mesmo corte do fluxo de caixa (sem standby, carteira e repasse do Giulliano)
      this.cashflow.getCashView(GptController.day(today)!, GptController.day(today)!),
    ])
    const lateOut = caixa.items.filter(i => i.kind === 'out' && i.late)
    const n = (a: { _sum: { value: unknown } }) => Number(a._sum.value ?? 0)
    return {
      mes: label,
      vendas: { quantidade: vendas._count, valor: n(vendas) },
      entradas: { recebido: n(recebido), recebidoQtd: recebido._count, aReceberNoMes: n(aReceber), aReceberQtd: aReceber._count },
      saidas: { pagas: n(saidasPagas), semBaixaNoMes: n(saidasAbertas), semBaixaQtd: saidasAbertas._count },
      atrasado: {
        entradasVencidasSemBaixa: caixa.overdueIn.total, entradasVencidasQtd: caixa.overdueIn.items.length,
        saidasVencidasSemBaixa: Math.round(lateOut.reduce((a, i) => a + i.value, 0) * 100) / 100, saidasVencidasQtd: lateOut.length,
      },
      saldoCaixaInformado: saldo ? { data: GptController.day(saldo.date), valor: Number(saldo.value) } : null,
      observacao: 'Entradas sem baixa ficam fora do caixa. Carteira de cobrança e clientes em standby não entram nos recebíveis.',
    }
  }

  @Get('vendas')
  async vendas(@Headers('x-api-key') key: string, @Query('ano') ano?: string, @Query('produto') produto?: string) {
    this.auth(key)
    return this.crm.getSalesByMonth(ano ? parseInt(ano, 10) : new Date().getFullYear(), produto || undefined)
  }

  @Get('fluxo')
  async fluxo(@Headers('x-api-key') key: string, @Query('de') de?: string, @Query('ate') ate?: string) {
    this.auth(key)
    const v = await this.cashflow.getCashView(de, ate)
    // por mês: entradas e saídas realizadas e previstas (itens do dia a dia do caixa)
    const months: Record<string, { entradasRealizadas: number; entradasPrevistas: number; saidasRealizadas: number; saidasPrevistas: number; saidasVencidasSemBaixa: number }> = {}
    for (const i of v.items) {
      const k = i.date.slice(0, 7)
      const m = (months[k] ??= { entradasRealizadas: 0, entradasPrevistas: 0, saidasRealizadas: 0, saidasPrevistas: 0, saidasVencidasSemBaixa: 0 })
      if (i.kind === 'in') i.realized ? (m.entradasRealizadas += i.value) : (m.entradasPrevistas += i.value)
      else if (i.late) m.saidasVencidasSemBaixa += i.value
      else i.realized ? (m.saidasRealizadas += i.value) : (m.saidasPrevistas += i.value)
    }
    return {
      periodo: { de: v.from, ate: v.to, hoje: v.today },
      saldoInformado: v.balance ? { data: v.balance.date, valor: v.balance.value } : null,
      porMes: months,
      entradasVencidasSemBaixa: v.overdueIn,
    }
  }

  @Get('entradas')
  async entradas(@Headers('x-api-key') key: string, @Query('mes') mes?: string, @Query('status') status?: string, @Query('cliente') cliente?: string) {
    this.auth(key)
    const today = new Date(); today.setUTCHours(0, 0, 0, 0)
    const where: Record<string, unknown> = { status: { not: 'CANCELLED' } }
    if (status === 'pagas') where.status = 'PAID'
    else if (status === 'abertas') where.status = { in: ['PENDING', 'SCHEDULED', 'OVERDUE'] }
    else if (status === 'vencidas') Object.assign(where, { status: { in: ['PENDING', 'OVERDUE'] }, dueDate: { lt: today } })
    if (mes && status !== 'vencidas') { const { start, end } = GptController.ym(mes); where.dueDate = { gte: start, lt: end } }
    if (cliente) where.client = { companyName: { contains: cliente, mode: 'insensitive' } }
    const rows = await this.prisma.payment.findMany({
      where, orderBy: { dueDate: 'asc' }, take: 300,
      select: { installment: true, totalInstallments: true, dueDate: true, paidAt: true, value: true, status: true, inCarteira: true, observation: true, client: { select: { companyName: true, standby: true } }, clientPlan: { select: { product: { select: { code: true } } } } },
    })
    return rows.map(r => ({
      cliente: GptController.mask(r.client?.companyName), programa: r.clientPlan?.product?.code ?? null, parcela: `${r.installment}/${r.totalInstallments}`,
      vencimento: GptController.day(r.dueDate), pagoEm: GptController.day(r.paidAt), valor: Number(r.value), status: r.status,
      carteiraCobranca: r.inCarteira, standby: r.client?.standby ?? false, obs: r.observation,
    }))
  }

  @Get('saidas')
  async saidas(@Headers('x-api-key') key: string, @Query('mes') mes?: string, @Query('status') status?: string, @Query('categoria') categoria?: string) {
    this.auth(key)
    const today = new Date(); today.setUTCHours(0, 0, 0, 0)
    const where: Record<string, unknown> = { ...GptController.NOT_GIU }
    if (status === 'pagas') where.status = 'PAGO'
    else if (status === 'abertas') where.status = { not: 'PAGO' }
    else if (status === 'vencidas') Object.assign(where, { status: { not: 'PAGO' }, dueDate: { lt: today } })
    if (mes && status !== 'vencidas') { const { start, end } = GptController.ym(mes); where.dueDate = { gte: start, lt: end } }
    if (categoria) where.category = categoria.toUpperCase()
    const rows = await this.prisma.expense.findMany({ where, orderBy: { dueDate: 'asc' }, take: 400, select: { description: true, category: true, costCenter: true, value: true, dueDate: true, paidAt: true, status: true } })
    return rows.map(r => ({ descricao: r.description, categoria: r.category, centro: r.costCenter, valor: Number(r.value), vencimento: GptController.day(r.dueDate), pagoEm: GptController.day(r.paidAt), status: r.status }))
  }

  @Get('clientes')
  async clientes(@Headers('x-api-key') key: string) {
    this.auth(key)
    const now = new Date()
    const rows = await this.prisma.client.findMany({
      where: { plans: { some: {} } },
      orderBy: { companyName: 'asc' },
      select: {
        companyName: true, responsible: true, status: true, standby: true, segment: true,
        plans: { orderBy: { startDate: 'desc' }, select: { status: true, value: true, startDate: true, endDate: true, cycleNumber: true, product: { select: { code: true, name: true } } } },
        payments: { where: { status: { in: ['PENDING', 'SCHEDULED', 'OVERDUE'] } }, select: { value: true, dueDate: true, inCarteira: true } },
      },
    })
    return rows.map(c => {
      const active = c.plans.some(p => p.status === 'ACTIVE' && (!p.endDate || p.endDate >= now))
      const future = c.payments.some(p => p.dueDate >= now && !p.inCarteira)
      return {
        cliente: GptController.mask(c.companyName), responsavel: GptController.mask(c.responsible?.split(' ')[0] ?? null), segmento: c.segment,
        situacao: active ? 'ativo' : future ? 'recorrente' : 'base', standby: c.standby,
        planos: c.plans.map(p => ({ programa: p.product?.code, valor: Number(p.value), inicio: GptController.day(p.startDate), fim: GptController.day(p.endDate), status: p.status, ciclo: p.cycleNumber })),
        emAberto: c.payments.filter(p => !p.inCarteira).reduce((a, p) => a + Number(p.value), 0),
        carteiraCobranca: c.payments.filter(p => p.inCarteira).reduce((a, p) => a + Number(p.value), 0),
      }
    })
  }

  @Get('crm')
  async crmResumo(@Headers('x-api-key') key: string, @Query('etapa') etapa?: string) {
    this.auth(key)
    const metrics = await this.crm.getMetrics({})
    const leads = await this.prisma.client.findMany({
      where: { leadStage: etapa ? etapa.toUpperCase() : { notIn: ['FECHADO', 'PERDIDO'] } },
      orderBy: { stageChangedAt: 'desc' }, take: 200,
      select: { companyName: true, leadStage: true, leadSource: true, estimatedRevenue: true, qualified: true, salesRep: true, createdAt: true, stageChangedAt: true },
    })
    return {
      metricas: metrics,
      leads: leads.map(l => ({ empresa: GptController.mask(l.companyName), etapa: l.leadStage, origem: l.leadSource, faturamento: l.estimatedRevenue, qualificado: l.qualified, vendedor: l.salesRep, criadoEm: GptController.day(l.createdAt), naEtapaDesde: GptController.day(l.stageChangedAt) })),
      etapas: 'GRUPO=Leads Grupo, NOVO, CONTATAR, FUP=Em contato, REUNIAO_AGENDADA=Agendado, EM_NEGOCIACAO, REPESCAGEM, PERDIDO, FECHADO=Ganho',
    }
  }

  @Get('onboarding')
  async onboardingResumo(@Headers('x-api-key') key: string) {
    this.auth(key)
    const board = await this.onboarding.board()
    return board.filter(b => !b.inactive).map(b => ({
      cliente: b.client.companyName, programa: b.productCode, concluido: b.completed, diasDesdeFechamento: b.daysSinceClose,
      feitos: `${b.doneCount}/${b.total}`, pendentes: b.items.filter(i => !i.done).map(i => i.label),
      d0: b.kickoff ? { data: GptController.day(new Date(b.kickoff.date)), status: b.kickoff.status } : null,
      d1: b.d1 ? { data: GptController.day(new Date(b.d1.date)), status: b.d1.status } : null,
      assinatura: b.signature?.status ?? null,
    }))
  }
}
