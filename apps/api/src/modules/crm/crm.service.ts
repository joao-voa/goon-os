import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { PrismaService } from '../../prisma/prisma.service'
import { ActivityLogService } from '../activity-log/activity-log.service'
import { PaymentsService } from '../payments/payments.service'
import { CommissionsService } from '../commissions/commissions.service'
import { ExpensesService } from '../expenses/expenses.service'
import { TAX_RATE, VICTOR_FRAGA, getNextCommissionPaymentDate } from '../../shared/constants'

// Leads mais antigos que esta data não são reimportados no sync (já entraram ou
// foram excluídos de propósito). Corte movido para 05/11/2026 19:08 (BRT).
const SYNC_CUTOFF = new Date('2026-11-05T22:08:00Z')

const VALID_LEAD_STAGES = [
  'GRUPO', // "Leads Grupo": entrou no grupo do WhatsApp, antes de virar lead trabalhado
  'NOVO',
  'CONTATAR',
  'FUP', // "Em Contato"
  'REUNIAO_AGENDADA', // "Agendado"
  'EM_NEGOCIACAO',
  'REPESCAGEM',
  'PERDIDO',
  'FECHADO', // "Ganho"
]

const STAGE_LABELS: Record<string, string> = {
  GRUPO: 'Leads Grupo',
  NOVO: 'Novo',
  CONTATAR: 'Contatar',
  FOLLOW_UP: 'Em Contato',
  FUP: 'Em Contato',
  REUNIAO_AGENDADA: 'Agendado',
  EM_NEGOCIACAO: 'Em Negociação',
  PROPOSTA_ENVIADA: 'Em Negociação', // legado
  REPESCAGEM: 'Repescagem',
  FECHADO: 'Ganho',
  PERDIDO: 'Perdido',
  RECUPERAR: 'Perdido', // legado — migrado para PERDIDO
  QUALIFICADO: 'Em Contato', // legado
}

// Normalizadores para dedup robusto de leads (ignoram formatação/acento/caixa).
const normDigits = (s?: string | null) => (s ? s.replace(/\D/g, '').replace(/^0+/, '').slice(-11) : '')
const normText = (s?: string | null) => (s ? s.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9]/g, '') : '')
const normEmailLc = (s?: string | null) => (s ? s.trim().toLowerCase() : '')

@Injectable()
export class CrmService {
  constructor(
    private prisma: PrismaService,
    private activityLog: ActivityLogService,
    private paymentsService: PaymentsService,
    private commissionsService: CommissionsService,
    private expensesService: ExpensesService,
  ) {}

  async findPipeline(params: { salesRep?: string; leadSource?: string; cardResponsible?: string }) {
    const { salesRep, leadSource, cardResponsible } = params

    const where: Record<string, unknown> = {
      leadStage: { not: null },
    }

    if (salesRep) where.salesRep = salesRep
    if (leadSource) where.leadSource = leadSource
    if (cardResponsible) where.cardResponsible = cardResponsible

    const leads = await this.prisma.client.findMany({
      where,
      select: {
        id: true,
        companyName: true,
        responsible: true,
        phone: true,
        whatsapp: true,
        email: true,
        leadStage: true,
        leadSource: true,
        salesRep: true,
        saleValue: true,
        paymentMethod: true,
        saleInstallments: true,
        installmentValue: true,
        entryValue: true,
        leadNotes: true,
        selectedModules: true,
        estimatedRevenue: true,
        segment: true,
        suggestedProduct: true,
        cardResponsible: true,
        qualified: true,
        leadMaterial: true,
        materialSentAt: true,
        stageChangedAt: true,
        createdAt: true,
        closedAt: true,
        kanbanOrder: true,
        plans: {
          where: { status: 'ACTIVE' },
          take: 1,
          include: { product: { select: { code: true } } },
        },
        // próxima reunião marcada (etiqueta no card)
        meetings: {
          where: { status: 'SCHEDULED', date: { gte: new Date(Date.now() - 3 * 3600000) } },
          orderBy: { date: 'asc' },
          take: 1,
          select: { date: true, type: true },
        },
      },
      orderBy: [{ kanbanOrder: 'asc' }, { createdAt: 'desc' }],
    })

    return leads.map(lead => {
      const fat = CrmService.parseMonthlyRevenue(lead.estimatedRevenue)
      return {
        ...lead,
        // normaliza estágios legados p/ os canônicos — senão o card não cai em
        // nenhuma coluna do kanban e "some" (lead contado mas invisível no quadro)
        leadStage: CrmService.normalizeStage(lead.leadStage),
        saleValue: lead.saleValue ? Number(lead.saleValue) : null,
        installmentValue: lead.installmentValue ? Number(lead.installmentValue) : null,
        entryValue: lead.entryValue ? Number(lead.entryValue) : null,
        productCode: lead.plans[0]?.product?.code ?? null,
        nextMeeting: lead.meetings[0] ?? null,
        meetings: undefined,
        faturamentoBand: CrmService.revenueBand(fat),
        isICP: CrmService.isICP(fat),
        plans: undefined,
      }
    })
  }

  async changeStage(id: string, toStage: string) {
    if (!VALID_LEAD_STAGES.includes(toStage)) {
      throw new BadRequestException(`Etapa inválida: ${toStage}`)
    }

    const client = await this.prisma.client.findUnique({
      where: { id },
      select: { id: true, companyName: true, leadStage: true, status: true },
    })

    if (!client) {
      throw new NotFoundException(`Cliente com ID ${id} não encontrado`)
    }

    const fromStage = client.leadStage
    const fromLabel = fromStage ? (STAGE_LABELS[fromStage] ?? fromStage) : 'Nenhum'
    const toLabel = STAGE_LABELS[toStage] ?? toStage

    if (toStage === 'FECHADO') {
      throw new BadRequestException(
        'Use o endpoint /api/crm/:id/close para fechar um lead',
      )
    }

    const updated = await this.prisma.client.update({
      where: { id },
      data: {
        leadStage: toStage,
        stageChangedAt: new Date(),
        status: toStage === 'PERDIDO' ? 'INACTIVE' : 'PROSPECT',
      },
    })

    await this.activityLog.log({
      clientId: id,
      entityType: 'CRM',
      entityId: id,
      action: 'STAGE_CHANGED',
      fromValue: fromStage ?? undefined,
      toValue: toStage,
      description: `Lead movido de ${fromLabel} para ${toLabel}`,
    })

    return updated
  }

  // Reordena os cards do kanban: atualiza a ordem manual (kanbanOrder) da coluna
  // alvo e, se o card mudou de coluna, o leadStage. FECHADO não passa por aqui
  // (o front abre o fluxo de fechamento).
  async reorder(dto: { id: string; toStage: string; orderedIds: string[] }) {
    const { id, toStage, orderedIds } = dto
    const client = await this.prisma.client.findUnique({ where: { id }, select: { leadStage: true } })
    if (!client) throw new NotFoundException(`Cliente ${id} não encontrado`)

    const ops: Prisma.PrismaPromise<unknown>[] = []
    if (toStage && client.leadStage !== toStage && toStage !== 'FECHADO') {
      ops.push(
        this.prisma.client.update({
          where: { id },
          data: {
            leadStage: toStage,
            stageChangedAt: new Date(),
            status: toStage === 'PERDIDO' ? 'INACTIVE' : 'PROSPECT',
          },
        }),
      )
    }
    orderedIds.forEach((cid, idx) => {
      ops.push(this.prisma.client.update({ where: { id: cid }, data: { kanbanOrder: idx } }))
    })
    await this.prisma.$transaction(ops)
    return { success: true }
  }

  async closeDeal(
    id: string,
    dto: {
      saleValue: number
      paymentMethod: string
      saleInstallments: number
      installmentValue: number
      productId: string
      paymentDay?: number
      firstInstallmentDate?: string
      commissionPercentage?: number
      wasAdvanced?: boolean
      advanceValue?: number
      closedAt?: string
      entryValue?: number
    },
  ) {
    const client = await this.prisma.client.findUnique({
      where: { id },
      select: { id: true, companyName: true, leadStage: true, salesRep: true },
    })

    if (!client) {
      throw new NotFoundException(`Cliente com ID ${id} não encontrado`)
    }

    const now = dto.closedAt ? new Date(dto.closedAt) : new Date()

    // 1. Update client: PROSPECT → ACTIVE, leadStage → FECHADO
    const updated = await this.prisma.client.update({
      where: { id },
      data: {
        status: 'ACTIVE',
        leadStage: 'FECHADO',
        saleValue: dto.saleValue,
        paymentMethod: dto.paymentMethod,
        saleInstallments: dto.saleInstallments,
        installmentValue: dto.installmentValue,
        entryValue: dto.entryValue && dto.entryValue > 0 ? dto.entryValue : null,
        closedAt: now,
      },
    })

    // 2. Create client plan
    const product = await this.prisma.product.findUnique({ where: { id: dto.productId } })
    if (!product) {
      throw new NotFoundException(`Produto com ID ${dto.productId} não encontrado`)
    }

    const plan = await this.prisma.clientPlan.create({
      data: {
        clientId: id,
        productId: dto.productId,
        value: dto.saleValue,
        paymentType: dto.paymentMethod,
        installments: dto.saleInstallments,
        installmentValue: dto.installmentValue,
        startDate: now,
        paymentDay: dto.paymentDay ?? now.getDate(),
        wasAdvanced: dto.wasAdvanced ?? false,
        advanceValue: dto.advanceValue ?? null,
      },
    })

    // 3. Create onboarding (if not exists)
    const existingOnboarding = await this.prisma.onboarding.findUnique({ where: { clientId: id } })
    if (!existingOnboarding) {
      await this.prisma.onboarding.create({
        data: { clientId: id, currentStage: 'CLIENT_CLOSED' },
      })
    }

    // 4. Create entry payment (if exists)
    let entryPayment: { id: string; value: number } | null = null
    if (dto.entryValue && dto.entryValue > 0) {
      const created = await this.prisma.payment.create({
        data: {
          clientId: id,
          clientPlanId: plan.id,
          installment: 0,
          totalInstallments: dto.saleInstallments,
          dueDate: now,
          value: dto.entryValue,
          status: 'PAID',
          paidAt: now,
        },
      })
      entryPayment = { id: created.id, value: dto.entryValue }
    }

    // 5. Auto-create payment installments
    const firstDate = dto.firstInstallmentDate ? new Date(dto.firstInstallmentDate) : (() => { const d = new Date(now); d.setDate(d.getDate() + 30); return d })()
    const paymentDay = dto.paymentDay ?? firstDate.getDate()
    const payments = await this.paymentsService.createBulk(id, plan.id, {
      // entrada conta como 1 das parcelas: 12x com entrada = entrada + 11 regulares
      totalInstallments: entryPayment ? dto.saleInstallments - 1 : dto.saleInstallments,
      labelTotal: dto.saleInstallments,
      value: dto.installmentValue,
      startDate: firstDate,
      paymentDay,
    })

    // 6. Auto-create commissions (if salesRep exists)
    let commissionsCreated = 0
    const salesRep = client.salesRep
    if (salesRep) {
      const percentage = dto.commissionPercentage ?? 10

      if (dto.wasAdvanced && dto.advanceValue) {
        // Cartão adiantado: comissão sobre o valor adiantado, tudo de uma vez
        await this.commissionsService.createForPayments(
          id,
          salesRep,
          percentage,
          [{
            id: payments[0].id,
            installment: 1,
            totalInstallments: 1,
            value: dto.advanceValue,
          }],
        )
        commissionsCreated = 1
      } else {
        // Entry commission: paid D+5
        if (entryPayment) {
          const entryLiquid = entryPayment.value * (1 - TAX_RATE)
          const entryCommissionValue = Math.round(entryLiquid * percentage) / 100
          const d5 = new Date(now)
          d5.setDate(d5.getDate() + 5)

          await this.prisma.commission.create({
            data: {
              clientId: id,
              paymentId: entryPayment.id,
              salesRep,
              percentage,
              baseValue: entryPayment.value,
              value: entryCommissionValue,
              installment: 0,
              totalInstallments: payments.length + 1,
              status: 'PENDING',
            },
          })

          await this.expensesService.create({
            description: `Comissao entrada ${salesRep} — ${client.companyName} (D+5)`,
            category: 'PESSOAS',
            value: entryCommissionValue,
            recurrence: 'UNICA',
            dueDate: d5,
            notes: `Comissao sobre entrada R$${entryPayment.value}. Repasse D+5.`,
          })
          commissionsCreated++
        }

        // Installment commissions
        const commissions = await this.commissionsService.createForPayments(
          id,
          salesRep,
          percentage,
          payments.map(p => ({
            id: p.id,
            installment: (entryPayment ? 1 : 0) + p.installment,
            totalInstallments: (entryPayment ? 1 : 0) + payments.length,
            value: typeof p.value === 'number' ? p.value : Number(p.value),
          })),
        )
        commissionsCreated += commissions.length
      }
    }

    // 7. Auto-create expense for commissions (if any)
    if (commissionsCreated > 0 && salesRep) {
      const percentage = dto.commissionPercentage ?? 10
      let totalCommissionValue: number

      if (dto.wasAdvanced && dto.advanceValue) {
        totalCommissionValue = Math.round(dto.advanceValue * (1 - TAX_RATE) * percentage) / 100
      } else {
        const allValues = [
          ...(entryPayment ? [entryPayment.value] : []),
          ...payments.map(p => typeof p.value === 'number' ? p.value : Number(p.value)),
        ]
        totalCommissionValue = allValues.reduce((sum, val) => sum + Math.round(val * (1 - TAX_RATE) * percentage) / 100, 0)
      }

      const commPayDate = getNextCommissionPaymentDate(now)

      await this.expensesService.create({
        description: `Comissao ${salesRep} — ${client.companyName}${dto.wasAdvanced ? ' (adiantado)' : ''}`,
        category: 'PESSOAS',
        value: Math.round(totalCommissionValue * 100) / 100,
        recurrence: 'UNICA',
        dueDate: commPayDate,
        notes: `Auto-gerada ao fechar venda. ${dto.wasAdvanced ? 'Valor adiantado: R$' + dto.advanceValue : commissionsCreated + ' parcelas' + (entryPayment ? ' (inclui entrada)' : '')}.`,
      })
    }

    // 7. Auto-create expense for tax (6% per installment)
    const allPayments = [...(entryPayment ? [{ value: entryPayment.value, dueDate: now, installment: 0 }] : []), ...payments.map(pay => ({ value: typeof pay.value === 'number' ? pay.value : Number(pay.value), dueDate: pay.dueDate ?? now, installment: pay.installment }))]
    for (const pay of allPayments) {
      const taxValue = Math.round(pay.value * TAX_RATE * 100) / 100
      if (taxValue > 0) {
        await this.expensesService.create({
          description: `Imposto 6% — ${client.companyName} P${pay.installment}`,
          category: 'IMPOSTOS',
          value: taxValue,
          recurrence: 'UNICA',
          dueDate: pay.dueDate,
          notes: `Imposto sobre parcela R$${pay.value}`,
        })
      }
    }

    // 7a. Repasse do João Afonso: 10% do líquido de tudo que fecha (se o plano ainda não tiver o João)
    const hasJoao = await this.prisma.planMentor.count({ where: { planId: plan.id, mentorName: { contains: 'João', mode: 'insensitive' } } })
    if (!hasJoao) {
      await this.prisma.planMentor.create({
        data: { planId: plan.id, mentorName: 'João Afonso', value: Math.round(dto.saleValue * (1 - TAX_RATE) * 0.1 * 100) / 100, notes: '10% do líquido' },
      })
      for (const pay of allPayments) {
        const v = Math.round(pay.value * (1 - TAX_RATE) * 0.1 * 100) / 100
        if (v <= 0) continue
        await this.expensesService.create({
          description: `Mentoria João Afonso — ${client.companyName} (${product.name}) parcela ${pay.installment}`,
          category: 'MENTORIA',
          value: v,
          recurrence: 'UNICA',
          dueDate: pay.dueDate,
          notes: 'Repasse João 10% do líquido',
        })
      }
    }

    // 7b. Repasse do Victor Fraga (5% de cada parcela de cliente novo, enquanto ele estiver na operação)
    // cliente que já tinha plano (não cancelado) = renovação: não conta
    const isRenewal = (await this.prisma.clientPlan.count({ where: { clientId: id, id: { not: plan.id }, status: { not: 'CANCELLED' } } })) > 0
    if (!isRenewal && now >= VICTOR_FRAGA.start && (!VICTOR_FRAGA.end || now <= VICTOR_FRAGA.end)) {
      await this.prisma.planMentor.create({
        data: { planId: plan.id, mentorName: VICTOR_FRAGA.name, value: Math.round(dto.saleValue * (1 - TAX_RATE) * VICTOR_FRAGA.percent * 100) / 100, notes: '5% do cash collected líquido (cliente novo)' },
      })
      for (const pay of allPayments) {
        const v = Math.round(pay.value * (1 - TAX_RATE) * VICTOR_FRAGA.percent * 100) / 100 // 5% do líquido (após imposto)
        if (v <= 0) continue
        await this.expensesService.create({
          description: `Mentoria ${VICTOR_FRAGA.name} — ${client.companyName} (${product.name}) parcela ${pay.installment}`,
          category: 'MENTORIA',
          value: v,
          recurrence: 'UNICA',
          dueDate: pay.dueDate,
          notes: `Repasse ${VICTOR_FRAGA.name} ${VICTOR_FRAGA.percent * 100}%`,
        })
      }
    }

    // 8. Log activity
    await this.activityLog.log({
      clientId: id,
      entityType: 'CRM',
      entityId: id,
      action: 'DEAL_CLOSED',
      fromValue: client.leadStage ?? undefined,
      toValue: 'FECHADO',
      description: `Lead ${client.companyName} fechado — ${product.name} R$${dto.saleValue}${entryPayment ? ' (entrada R$' + dto.entryValue + ')' : ''} | ${payments.length} parcelas + ${commissionsCreated} comissoes criadas`,
    })

    return { client: updated, plan, paymentsCreated: payments.length + (entryPayment ? 1 : 0), commissionsCreated }
  }

  async getInteractions(clientId: string) {
    return this.prisma.leadInteraction.findMany({
      where: { clientId },
      orderBy: { createdAt: 'desc' },
    })
  }

  async addInteraction(dto: {
    clientId: string
    type: string
    description: string
    userId?: string
    userName?: string
    scheduledAt?: Date | string
  }) {
    // Autor: resolve o nome pelo usuário logado (JWT)
    let userName = dto.userName
    if (dto.userId && !userName) {
      const u = await this.prisma.user.findUnique({ where: { id: dto.userId }, select: { name: true, email: true } })
      userName = u?.name ?? u?.email ?? undefined
    }
    const interaction = await this.prisma.leadInteraction.create({
      data: {
        clientId: dto.clientId,
        type: dto.type,
        description: dto.description,
        userId: dto.userId,
        userName,
        scheduledAt: dto.scheduledAt ? new Date(dto.scheduledAt) : undefined,
      },
    })

    await this.activityLog.log({
      clientId: dto.clientId,
      entityType: 'CRM',
      entityId: interaction.id,
      action: 'INTERACTION_ADDED',
      description: `${dto.type}: ${dto.description.substring(0, 100)}`,
    })

    return interaction
  }

  async getMetrics(params: { faturamento?: string } = {}) {
    const now = new Date()
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1)

    // All prospects (anyone that ever entered the pipeline)
    const allProspects = await this.prisma.client.findMany({
      where: { leadStage: { not: null } },
      select: { id: true, leadStage: true, leadSource: true, salesRep: true, stageChangedAt: true, createdAt: true, closedAt: true, saleValue: true, estimatedRevenue: true },
    })

    // Faturamento / ICP filter (does not change unfiltered ICP split below)
    const filter = params.faturamento
    const prospects = filter && filter !== 'ALL'
      ? allProspects.filter(p => {
          const v = CrmService.parseMonthlyRevenue(p.estimatedRevenue)
          if (filter === 'ICP') return CrmService.isICP(v)
          if (filter === 'FORA') return v !== null && !CrmService.isICP(v)
          if (filter === 'NAO_INFORMADO') return v === null
          return CrmService.revenueBand(v) === filter
        })
      : allProspects

    const norm = (s: string | null) => (s === 'FOLLOW_UP' ? 'FUP' : s)

    // ---- Count by current stage ----
    const byStage: Record<string, number> = {}
    for (const p of prospects) {
      const st = norm(p.leadStage)!
      byStage[st] = (byStage[st] ?? 0) + 1
    }

    // ---- Funnel (cumulative "reached" among non-lost leads) ----
    // A lead at stage N is counted as having passed every earlier stage.
    const nonLost = prospects.filter(p => norm(p.leadStage) !== 'PERDIDO')
    const reached: Record<string, number> = {}
    for (const stage of CrmService.PIPE) reached[stage] = 0
    for (const p of nonLost) {
      const idx = CrmService.PIPE.indexOf(norm(p.leadStage)!)
      if (idx < 0) continue
      for (let i = 0; i <= idx; i++) reached[CrmService.PIPE[i]]++
    }
    const funnel = CrmService.PIPE.map((stage, i) => {
      const count = reached[stage]
      const prev = i > 0 ? reached[CrmService.PIPE[i - 1]] : null
      const conversionFromPrev = prev && prev > 0 ? Math.round((count / prev) * 100) : null
      return { stage, count, conversionFromPrev }
    })
    // Bottleneck = lowest conversion between consecutive stages
    let bottleneck: string | null = null
    let worst = Infinity
    for (const f of funnel) {
      if (f.conversionFromPrev !== null && f.conversionFromPrev < worst) {
        worst = f.conversionFromPrev
        bottleneck = f.stage
      }
    }

    // ---- Cards ----
    const stageCount = (s: string) => byStage[s] ?? 0
    const closedAll = prospects.filter(p => norm(p.leadStage) === 'FECHADO')
    const closedValueTotal = closedAll.reduce((s, p) => s + Number(p.saleValue ?? 0), 0)
    const closedCountTotal = closedAll.length
    const ticketMedio = closedCountTotal > 0 ? Math.round(closedValueTotal / closedCountTotal) : 0

    const activeLeads = prospects.filter(p => !['FECHADO', 'PERDIDO'].includes(norm(p.leadStage)!))
    const newThisMonth = prospects.filter(p => p.createdAt >= startOfMonth).length
    const closedThisMonthArr = prospects.filter(p => norm(p.leadStage) === 'FECHADO' && p.closedAt && p.closedAt >= startOfMonth)
    const closedCount = closedThisMonthArr.length
    const closedValue = closedThisMonthArr.reduce((sum, p) => sum + Number(p.saleValue ?? 0), 0)
    const lostThisMonth = prospects.filter(p => norm(p.leadStage) === 'PERDIDO' && p.stageChangedAt && p.stageChangedAt >= startOfMonth).length

    const cards = {
      leadsAtivos: activeLeads.length,
      novosNoPeriodo: newThisMonth,
      qualificados: stageCount('QUALIFICADO'),
      reunioesAgendadas: stageCount('REUNIAO_AGENDADA'),
      propostasEnviadas: stageCount('PROPOSTA_ENVIADA'), // legado (0 após unificação)
      emNegociacao: stageCount('EM_NEGOCIACAO') + stageCount('PROPOSTA_ENVIADA'),
      fechadosGanho: stageCount('FECHADO'),
      fechadosPerdido: stageCount('PERDIDO'),
      valorTotalFechado: closedValueTotal,
      ticketMedio,
    }

    // ---- Conversion rate (won vs decided, this month) ----
    const totalWithOutcome = closedCount + lostThisMonth
    const conversionRate = totalWithOutcome > 0 ? Math.round((closedCount / totalWithOutcome) * 100) : 0

    // Average days in current stage
    const avgDaysInStage = activeLeads.length > 0
      ? Math.round(activeLeads.reduce((sum, p) => {
          const from = p.stageChangedAt ?? p.createdAt
          return sum + (now.getTime() - from.getTime()) / (1000 * 60 * 60 * 24)
        }, 0) / activeLeads.length)
      : 0

    // Performance by salesRep
    const repStats: Record<string, { total: number; closed: number; lost: number; value: number }> = {}
    for (const p of prospects) {
      const rep = p.salesRep ?? 'Sem vendedor'
      if (!repStats[rep]) repStats[rep] = { total: 0, closed: 0, lost: 0, value: 0 }
      repStats[rep].total++
      if (norm(p.leadStage) === 'FECHADO') {
        repStats[rep].closed++
        repStats[rep].value += Number(p.saleValue ?? 0)
      }
      if (norm(p.leadStage) === 'PERDIDO') repStats[rep].lost++
    }

    // Stale leads (> 7 days without movement)
    const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000)
    const staleLeads = activeLeads.filter(p => {
      const from = p.stageChangedAt ?? p.createdAt
      return from < sevenDaysAgo
    }).length

    const pendingFollowUps = await this.prisma.leadInteraction.count({
      where: { scheduledAt: { gte: now }, type: 'FOLLOW_UP' },
    })

    // ---- Lead source breakdown (volume + quality) ----
    const qIdx = CrmService.PIPE.indexOf('QUALIFICADO')
    const sourceMap: Record<string, { leads: number; qualified: number; closed: number; lostCount: number }> = {}
    for (const p of prospects) {
      const src = p.leadSource ?? 'nao_informado'
      if (!sourceMap[src]) sourceMap[src] = { leads: 0, qualified: 0, closed: 0, lostCount: 0 }
      sourceMap[src].leads++
      const stage = norm(p.leadStage)!
      const idx = CrmService.PIPE.indexOf(stage)
      if (stage !== 'PERDIDO' && idx >= qIdx) sourceMap[src].qualified++
      if (stage === 'FECHADO') sourceMap[src].closed++
      if (stage === 'PERDIDO') sourceMap[src].lostCount++
    }
    const bySource = Object.entries(sourceMap)
      .map(([source, v]) => ({
        source,
        leads: v.leads,
        qualified: v.qualified,
        closed: v.closed,
        conversion: v.leads > 0 ? Math.round((v.closed / v.leads) * 100) : 0,
      }))
      .sort((a, b) => b.closed - a.closed || b.leads - a.leads)

    // ---- ICP split (always over the unfiltered base) ----
    let icpDentro = 0, icpFora = 0, icpNaoInformado = 0
    const byBand: Record<string, number> = {}
    for (const p of allProspects) {
      const v = CrmService.parseMonthlyRevenue(p.estimatedRevenue)
      const band = CrmService.revenueBand(v)
      byBand[band] = (byBand[band] ?? 0) + 1
      if (v === null) icpNaoInformado++
      else if (CrmService.isICP(v)) icpDentro++
      else icpFora++
    }

    // ---- Meetings block (current month) ----
    const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 1)
    const monthMeetings = await this.prisma.meeting.findMany({
      where: { date: { gte: startOfMonth, lt: monthEnd } },
      select: { status: true },
    })
    const mCount = (s: string) => monthMeetings.filter(m => m.status === s).length
    const mtgDone = mCount('DONE')
    const mtgCancelled = mCount('CANCELLED')
    const mtgRescheduled = mCount('RESCHEDULED')
    const mtgNoShow = mCount('NO_SHOW')
    const mtgScheduled = mCount('SCHEDULED')
    const mtgTotal = monthMeetings.length
    const meetings = {
      agendadas: mtgTotal,
      feitas: mtgDone,
      canceladas: mtgCancelled,
      reagendadas: mtgRescheduled,
      noShow: mtgNoShow,
      scheduled: mtgScheduled,
      showRate: mtgTotal > 0 ? Math.round((mtgDone / mtgTotal) * 100) : 0,
      feitasPct: mtgTotal > 0 ? Math.round((mtgDone / mtgTotal) * 100) : 0,
      canceladasPct: mtgTotal > 0 ? Math.round((mtgCancelled / mtgTotal) * 100) : 0,
      reagendadasPct: mtgTotal > 0 ? Math.round((mtgRescheduled / mtgTotal) * 100) : 0,
    }

    return {
      // ---- new structured blocks ----
      cards,
      funnel,
      bottleneck,
      meetings,
      bySource,
      icp: { dentro: icpDentro, fora: icpFora, naoInformado: icpNaoInformado, byBand },
      filterApplied: filter ?? 'ALL',
      // ---- legacy fields (kept for compatibility) ----
      byStage,
      newThisMonth,
      closedThisMonth: closedCount,
      closedValueThisMonth: closedValue,
      lostThisMonth,
      conversionRate,
      avgDaysInStage,
      staleLeads,
      pendingFollowUps,
      bySalesRep: repStats,
    }
  }

  // Estágios legados -> canônicos do kanban (CRM_STAGES). Mantém o card visível.
  static readonly STAGE_ALIAS: Record<string, string> = {
    FOLLOW_UP: 'FUP',
    QUALIFICADO: 'FUP',
    PROPOSTA_ENVIADA: 'EM_NEGOCIACAO',
    RECUPERAR: 'PERDIDO',
  }
  static normalizeStage(s: string | null): string | null {
    if (!s) return s
    return CrmService.STAGE_ALIAS[s] ?? s
  }

  // ===== Faturamento / ICP helpers =====
  static readonly PIPE = ['NOVO', 'CONTATAR', 'FUP', 'REUNIAO_AGENDADA', 'EM_NEGOCIACAO', 'FECHADO']
  static readonly ICP_THRESHOLD = 100000 // R$/mês

  /** Best-effort parse of messy free-text monthly revenue into a number (R$/mês). Returns null when unparseable. */
  static parseMonthlyRevenue(raw: string | null | undefined): number | null {
    if (!raw) return null
    let s = String(raw).toLowerCase().trim()
    if (!s) return null
    const original = s
    // "até X" expresses an upper bound — should land in the band *below* X
    // \b não funciona após "é" acentuado; usa fronteira por espaço/início/fim
    const isUpperBound = /(?:^|\s)at[eé](?:\s|$)/.test(original) && !/entre/.test(original)
    // obvious junk / non-answers
    if (/^(0|n[aã]o sei|nao informado|hoje|come[cç]ando|estou come[cç]ando|estamos|comecei|sim|nao|teste)/.test(s)) {
      if (s === '0') return null
    }
    // strip currency + period markers
    s = s.replace(/r\$|\$|\/m[eê]s|por m[eê]s|ao m[eê]s|mensal|mensais|\/ano|anual/g, ' ')

    // detect range "entre X e Y" -> use lower bound X
    const rangeMatch = s.match(/entre(.+?)\be\b(.+)/)
    if (rangeMatch) s = rangeMatch[1]
    // "acima de" / "+" / ">" keep the number as floor
    s = s.replace(/acima de|mais de|>=?|\+/g, ' ')

    // find first numeric token
    const numMatch = s.match(/(\d[\d.,]*)/)
    if (!numMatch) return null
    let token = numMatch[1]

    // multiplier from surrounding text
    let mult = 1
    const after = s.slice(s.indexOf(token) + token.length, s.indexOf(token) + token.length + 12)
    const ctx = (token + ' ' + after)
    if (/\bmm\b|\bmi\b|milh|\bm\b|mtoi|milhao|milhões|milhoes/.test(ctx)) mult = 1_000_000
    else if (/\bk\b|mil\b|\bmil/.test(ctx)) mult = 1_000

    // normalize number formatting
    const hasDot = token.includes('.')
    const hasComma = token.includes(',')
    if (hasDot && hasComma) {
      // 1.200.000,00 -> dots thousands, comma decimal
      token = token.replace(/\./g, '').replace(',', '.')
    } else if (hasComma) {
      token = token.replace(',', '.')
    } else if (hasDot) {
      // ambiguous: "1.2" (decimal, with multiplier) vs "200.000" (thousands)
      if (mult > 1) {
        // keep as decimal
      } else {
        token = token.replace(/\./g, '')
      }
    }
    let value = parseFloat(token)
    if (isNaN(value)) return null
    value = value * mult
    // "até X" -> nudge below X so it bands as up-to-X
    if (isUpperBound) value -= 1

    // sanity bounds: ignore absurd or trivially small
    if (value < 100 || value > 5_000_000_000) return null
    return Math.round(value)
  }

  static revenueBand(value: number | null): string {
    if (value === null) return 'NAO_INFORMADO'
    if (value < 50_000) return 'ATE_50K'
    if (value < 100_000) return '50_100K'
    if (value < 500_000) return '100_500K'
    if (value < 1_000_000) return '500K_1M'
    return 'ACIMA_1M'
  }

  static isICP(value: number | null): boolean {
    return value !== null && value >= CrmService.ICP_THRESHOLD
  }

  async syncFromSheets(): Promise<{ imported: number; skipped: number; errors: string[]; lastSync: Date | null }> {
    // Só puxa leads criados depois da última sincronização (lead excluído no
    // sistema continua na planilha e não pode voltar). Margem de 1h para o
    // atraso entre o formulário e a planilha. A última sync vem do AuditLog.
    const last = await this.prisma.auditLog.findFirst({
      where: { method: 'POST', path: { contains: '/api/crm/sync-sheets' }, statusCode: { lt: 400 } },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    })
    const lastSync = last?.createdAt ?? null
    const sinceLast = lastSync ? new Date(lastSync.getTime() - 3600000) : SYNC_CUTOFF
    const cutoff = sinceLast > SYNC_CUTOFF ? sinceLast : SYNC_CUTOFF

    const SHEETS = [
      {
        name: 'Meta Ads',
        url: 'https://docs.google.com/spreadsheets/d/1q8aLXTZiEvE8FE2d9NSnm50CZJVwz9G7Oy3EnS33FhY/gviz/tq?tqx=out:csv&sheet=0',
        type: 'meta' as const,
      },
      {
        name: 'Respondi',
        url: 'https://docs.google.com/spreadsheets/d/1ahwY6sYpWT0WSv42J6zKtGPtg5PjCWncDCJXHX28Zp0/gviz/tq?tqx=out:csv&sheet=0',
        type: 'respondi' as const,
      },
      {
        name: 'Meta TikTok Scale',
        url: 'https://docs.google.com/spreadsheets/d/1NcbmiSCxxx7N8id0hHf2A52nwurhnqodF66dxc2fAIo/gviz/tq?tqx=out:csv&sheet=0',
        type: 'metaTts' as const,
      },
      {
        name: 'Meta TikTok Scale 2',
        url: 'https://docs.google.com/spreadsheets/d/1g76dwU7B2_E99TywNcS2tEkpnQVgJOI7oFtKMycGBo0/gviz/tq?tqx=out:csv&sheet=0',
        type: 'metaTts' as const,
      },
      {
        name: 'Formulário TikTok (Meta)',
        url: 'https://docs.google.com/spreadsheets/d/1zcEeyC0HUbFt0_Cg_Ki7X2jYa1_lS-rjiBm2gT0S3lw/gviz/tq?tqx=out:csv&sheet=0',
        type: 'metaTts' as const,
      },
      {
        name: 'Formulário Mentoria (Meta)',
        url: 'https://docs.google.com/spreadsheets/d/1TL6hzQ8EpJDnGFZq00umUDTUtMQ3o4GxjW1Rt3v_rs4/gviz/tq?tqx=out:csv&sheet=0',
        type: 'metaMentoria' as const,
      },
      {
        name: 'Respondi 2',
        url: 'https://docs.google.com/spreadsheets/d/1YZ14lNMh4iE4x8bUHkFLTI6o3IJFvUwIVL58aKhd47I/gviz/tq?tqx=out:csv&sheet=0',
        type: 'respondi2' as const,
      },
    ]

    let imported = 0
    let skipped = 0
    const errors: string[] = []

    // Pré-carrega TODOS os clientes existentes (qualquer stage, inclusive
    // PERDIDO/FECHADO) e indexa por telefone/whatsapp/nome/email normalizados.
    // Assim uma variação de formatação ("(51) 9..." vs "5199..." ou
    // "Test Brand" vs "TestBrand") não escapa e re-entra como novo.
    const existentes = await this.prisma.client.findMany({
      select: { phone: true, whatsapp: true, companyName: true, email: true },
    })
    const seenPhones = new Set<string>()
    const seenNames = new Set<string>()
    const seenEmails = new Set<string>()
    for (const c of existentes) {
      for (const ph of [normDigits(c.phone), normDigits(c.whatsapp)]) if (ph.length >= 10) seenPhones.add(ph)
      const n = normText(c.companyName); if (n) seenNames.add(n)
      const e = normEmailLc(c.email); if (e) seenEmails.add(e)
    }

    for (const sheet of SHEETS) {
      try {
        const response = await fetch(sheet.url)
        if (!response.ok) {
          errors.push(`${sheet.name}: erro ao acessar planilha (${response.status})`)
          continue
        }
        const csv = await response.text()
        const rows = this.parseCsv(csv)
        if (rows.length <= 1) continue // header only

        const header = rows[0]
        const dataRows = rows.slice(1)

        for (const row of dataRows) {
          try {
            const record = this.mapRow(header, row)
            const lead = sheet.type === 'meta'
              ? this.parseMetaLead(record)
              : sheet.type === 'metaTts'
                ? this.parseMetaFormLead(record, 'form_tiktok_meta', 'TTS')
              : sheet.type === 'metaMentoria'
                ? this.parseMetaFormLead(record, 'form_mentoria_meta', null)
              : sheet.type === 'respondi2'
                ? this.parseRespondi2Lead(record)
                : this.parseRespondiLead(record)

            if (!lead || !lead.companyName || lead.companyName.length < 2) {
              skipped++
              continue
            }

            // Corte de importação: anteriores à última sync (ou ao SYNC_CUTOFF) não sobem de novo.
            if (lead.createdAt && new Date(lead.createdAt) < cutoff) {
              skipped++
              continue
            }

            // Skip spam/invalid leads
            if (this.isSpamLead(lead, record)) {
              skipped++
              continue
            }

            // Dedup normalizado: telefone/whatsapp (só dígitos), nome (sem
            // acento/espaço/caixa) e email (minúsculo). Cobre re-entrada de
            // lead antigo com formatação diferente e duplicata dentro do sync.
            const lPh = normDigits(lead.phone)
            const lWa = normDigits(lead.whatsapp)
            const lName = normText(lead.companyName)
            const lEmail = normEmailLc(lead.email)
            const isDup =
              (lPh.length >= 10 && seenPhones.has(lPh)) ||
              (lWa.length >= 10 && seenPhones.has(lWa)) ||
              (lName && seenNames.has(lName)) ||
              (lEmail && seenEmails.has(lEmail))
            if (isDup) {
              skipped++
              continue
            }

            await this.prisma.client.create({ data: lead })
            imported++
            // registra os identificadores pra não duplicar no mesmo sync
            if (lPh.length >= 10) seenPhones.add(lPh)
            if (lWa.length >= 10) seenPhones.add(lWa)
            if (lName) seenNames.add(lName)
            if (lEmail) seenEmails.add(lEmail)
          } catch {
            skipped++
          }
        }
      } catch (err) {
        errors.push(`${sheet.name}: ${err instanceof Error ? err.message : 'erro desconhecido'}`)
      }
    }

    return { imported, skipped, errors, lastSync }
  }

  private parseCsv(csv: string): string[][] {
    const rows: string[][] = []
    let current = ''
    let inQuotes = false
    let row: string[] = []

    for (let i = 0; i < csv.length; i++) {
      const char = csv[i]
      const next = csv[i + 1]

      if (inQuotes) {
        if (char === '"' && next === '"') {
          current += '"'
          i++
        } else if (char === '"') {
          inQuotes = false
        } else {
          current += char
        }
      } else {
        if (char === '"') {
          inQuotes = true
        } else if (char === ',') {
          row.push(current)
          current = ''
        } else if (char === '\n' || (char === '\r' && next === '\n')) {
          row.push(current)
          current = ''
          rows.push(row)
          row = []
          if (char === '\r') i++
        } else {
          current += char
        }
      }
    }
    if (current || row.length > 0) {
      row.push(current)
      rows.push(row)
    }
    return rows
  }

  private mapRow(header: string[], row: string[]): Record<string, string> {
    const record: Record<string, string> = {}
    for (let i = 0; i < header.length; i++) {
      record[header[i]] = row[i] ?? ''
    }
    return record
  }

  private parseMetaLead(r: Record<string, string>) {
    const companyName = r['qual_o_nome_da_sua_marca?']?.trim()
    const responsible = r['full_name']?.trim()
    const whatsapp = r['whatsapp_number']?.trim() || null
    const email = r['email']?.trim() || null
    const cargo = r['qual_é_seu_cargo_na_empresa?']?.trim()
    const faturamento = r['qual_é_seu_faturamento_anual?']?.trim()
    const instagram = r['deixe_aqui_o_instagram_da_sua_marca:_@']?.trim()
    const website = r['website']?.trim()
    const platform = r['platform']?.trim()
    const createdTime = r['created_time']?.trim()

    const notes = [
      cargo ? `Cargo: ${cargo}` : null,
      instagram ? `IG: ${instagram}` : null,
      website ? `Site: ${website}` : null,
      `Plataforma: ${platform === 'fb' ? 'Facebook' : 'Instagram'}`,
    ].filter(Boolean).join(' | ')

    return {
      companyName: companyName || responsible || '',
      responsible: responsible || companyName || '',
      whatsapp,
      phone: whatsapp,
      email,
      estimatedRevenue: faturamento || null,
      segment: 'Moda',
      status: 'PROSPECT',
      leadStage: 'NOVO',
      leadSource: 'meta_ads',
      leadNotes: notes || null,
      stageChangedAt: this.parseSheetDate(createdTime),
      createdAt: this.parseSheetDate(createdTime),
    }
  }

  /**
   * Formulários Meta Lead Ads (TikTok Scale e Aplicação Mentoria). Colunas:
   * nome_completo, número_do_whatsapp, nome_da_empresa, modelo do negócio,
   * faturamento MENSAL, + estoque (TikTok) ou principal desafio (Mentoria).
   * Respostas vêm com "_" no lugar de espaço.
   */
  private parseMetaFormLead(r: Record<string, string>, leadSource: string, suggestedProduct: string | null) {
    const pick = (kw: string) => {
      const key = Object.keys(r).find(k => k.toLowerCase().includes(kw))
      return key ? r[key]?.trim().replace(/_/g, ' ') : undefined
    }
    const responsible = pick('nome_completo')
    const companyName = pick('nome_da_empresa')
    const whatsapp = pick('whatsapp') || null
    const modelo = pick('modelo_principal')
    const estoque = pick('estoque')
    const desafio = pick('desafio')
    const faturamento = pick('faturamento')
    const website = pick('site')
    const campaign = r['campaign_name']?.trim()
    const platform = r['platform']?.trim()
    const createdTime = r['created_time']?.trim()
    // WhatsApp às vezes vem sem DDI ("51997718921"): completa com 55
    const digits = (whatsapp ?? '').replace(/\D/g, '')
    const phone = digits ? `+${digits.length <= 11 ? '55' + digits : digits}` : null

    const notes = [
      modelo ? `Modelo: ${modelo}` : null,
      estoque ? `Estoque: ${estoque}` : null,
      desafio ? `Desafio: ${desafio}` : null,
      website ? `Site: ${website}` : null,
      campaign ? `Campanha: ${campaign}` : null,
      `Plataforma: ${platform === 'fb' ? 'Facebook' : 'Instagram'}`,
    ].filter(Boolean).join(' | ')

    return {
      companyName: companyName || responsible || '',
      responsible: responsible || companyName || '',
      whatsapp: phone,
      phone,
      email: null,
      estimatedRevenue: faturamento || null,
      suggestedProduct,
      segment: 'Moda',
      status: 'PROSPECT',
      leadStage: 'NOVO',
      leadSource,
      leadNotes: notes || null,
      stageChangedAt: this.parseSheetDate(createdTime),
      createdAt: this.parseSheetDate(createdTime),
    }
  }

  /** Parseia a data da planilha. Formato ISO com fuso (Meta) vai direto;
   * "YYYY-MM-DD HH:MM:SS" (Respondi, hora BR sem fuso) é tratado como BRT (-03:00). */
  private parseSheetDate(s?: string): Date {
    if (!s) return new Date()
    const t = s.trim()
    if (/(Z|[+-]\d{2}:?\d{2})$/.test(t)) {
      const d = new Date(t)
      return isNaN(d.getTime()) ? new Date() : d
    }
    const d = new Date(t.replace(' ', 'T') + '-03:00')
    return isNaN(d.getTime()) ? new Date() : d
  }

  private parseRespondiLead(r: Record<string, string>) {
    const fullName = r['Qual o seu nome completo?']?.trim()
    const nickname = r['E como você prefere ser chamado?']?.trim()
    const email = r['Qual o seu email?']?.trim() || null
    const whatsapp = r['Qual o seu Whatsapp com DDD?']?.trim() || null
    const companyName = r['Qual o nome da sua marca, ___?']?.trim()
    const cargo = r['E qual é o seu cargo na empresa?']?.trim()
    const faturamento = r['Qual é o seu faturamento anual?']?.trim()
    const createdTime = r['Data']?.trim()

    const notes = [
      cargo ? `Cargo: ${cargo}` : null,
      'Fonte: Respondi',
    ].filter(Boolean).join(' | ')

    return {
      companyName: companyName || fullName || '',
      responsible: nickname || fullName || '',
      whatsapp: whatsapp ? `+${whatsapp.replace(/\D/g, '')}` : null,
      phone: whatsapp ? `+${whatsapp.replace(/\D/g, '')}` : null,
      email,
      estimatedRevenue: faturamento || null,
      segment: 'Moda',
      status: 'PROSPECT',
      leadStage: 'NOVO',
      leadSource: 'respondi',
      leadNotes: notes || null,
      stageChangedAt: this.parseSheetDate(createdTime),
      createdAt: this.parseSheetDate(createdTime),
    }
  }

  /**
   * Segunda planilha Respondi (colunas: nome, @Instagram da marca, tipo de
   * negócio, WhatsApp, faturamento MENSAL, Data). Sem email. A marca é o @.
   * Usa busca por palavra-chave no header (robusto a quebras de linha).
   */
  private parseRespondi2Lead(r: Record<string, string>) {
    const pick = (kw: string) => {
      const key = Object.keys(r).find(k => k.toLowerCase().includes(kw.toLowerCase()))
      return key ? r[key]?.trim() : undefined
    }
    const name = pick('informe seu nome') ?? pick('seu nome')
    const brand = pick('@ do instagram') ?? pick('instagram da sua marca')
    const negocio = pick('descrevem o seu negócio') ?? pick('negócio')
    const whatsapp = pick('whatsapp')
    const faturamento = pick('faturamento')
    const createdTime = pick('data')

    const igHandle = brand ? (brand.startsWith('@') ? brand : `@${brand}`) : ''
    const companyName = (brand || name || '').replace(/^@/, '').trim()

    const notes = [
      igHandle ? `IG: ${igHandle}` : null,
      negocio ? `Negócio: ${negocio}` : null,
      'Fonte: Respondi',
    ].filter(Boolean).join(' | ')

    return {
      companyName: companyName || name || '',
      responsible: name || companyName || '',
      whatsapp: whatsapp ? `+${whatsapp.replace(/\D/g, '')}` : null,
      phone: whatsapp ? `+${whatsapp.replace(/\D/g, '')}` : null,
      email: null,
      estimatedRevenue: faturamento || null,
      segment: 'Moda',
      status: 'PROSPECT',
      leadStage: 'NOVO',
      leadSource: 'respondi',
      leadNotes: notes || null,
      stageChangedAt: this.parseSheetDate(createdTime),
      createdAt: this.parseSheetDate(createdTime),
    }
  }

  private isSpamLead(lead: { companyName: string; responsible: string; email?: string | null }, raw: Record<string, string>): boolean {
    const name = lead.companyName.toLowerCase()

    // Nome só de pontuação ("......."): normalizado vira vazio, escapa do dedup
    // e re-entra a cada sync
    if (!normText(name)) return true
    const cargo = (raw['qual_é_seu_cargo_na_empresa?'] || raw['E qual é o seu cargo na empresa?'] || '').toLowerCase()
    const faturamento = (raw['qual_é_seu_faturamento_anual?'] || raw['Qual é o seu faturamento anual?'] || '').toLowerCase()

    // Lead de teste do Meta ("<test lead: dummy data for ...>")
    if (/test lead|dummy data/i.test(name)) return true
    // Name too short or numeric
    if (name.length < 3 || /^\d+$/.test(name)) return true
    // Name is a single letter repeated (nnnn, jjj, aaaa) — junk/test entry
    const letters = name.replace(/[^a-zà-ú]/gi, '')
    if (letters.length >= 2 && new Set(letters).size === 1) return true
    // Responsible/contact name is also single-letter junk (e.g. "Jjj")
    const respLetters = (lead.responsible || '').toLowerCase().replace(/[^a-zà-ú]/gi, '')
    if (letters.length <= 4 && respLetters.length >= 2 && new Set(respLetters).size === 1) return true
    // All fields identical (test/spam)
    if (name === cargo && cargo === faturamento) return true
    // Known spam patterns
    if (/^(sim|nao|teste|99|00)$/i.test(faturamento)) return true

    return false
  }

  async getSuggestions() {
    const [salesReps, mentors] = await Promise.all([
      this.prisma.client.findMany({
        where: { salesRep: { not: null } },
        select: { salesRep: true },
        distinct: ['salesRep'],
      }),
      this.prisma.planMentor.findMany({
        select: { mentorName: true },
        distinct: ['mentorName'],
      }),
    ])

    return {
      salesReps: salesReps.map(s => s.salesRep).filter(Boolean),
      mentors: mentors.map(m => m.mentorName),
    }
  }

  /** Vendas por mês (contratos fechados por closedAt) — valor total do contrato. */
  // ---- Metas de vendas (R$ e quantidade, por produto) ----
  //   product = 'GERAL' (meta total) ou código do programa (GE, GI, TTS...)
  async getGoals(year: number, product = 'GERAL') {
    const prod = product || 'GERAL'
    const goals = await this.prisma.salesGoal.findMany({ where: { year, product: prod } })
    const map = new Map(goals.map(g => [g.month, g]))
    const months = Array.from({ length: 12 }, (_, i) => {
      const g = map.get(i + 1)
      return { month: i + 1, targetValue: g ? Number(g.targetValue) : 0, targetCount: g?.targetCount ?? 0 }
    })
    return {
      year,
      product: prod,
      months,
      totalValue: months.reduce((s, m) => s + m.targetValue, 0),
      totalCount: months.reduce((s, m) => s + m.targetCount, 0),
    }
  }

  async setGoals(dto: { year: number; month?: number; product?: string; targetValue?: number; targetCount?: number; applyAll?: boolean }) {
    const { year, month, targetValue = 0, targetCount = 0, applyAll } = dto
    const product = dto.product || 'GERAL'
    const data = { targetValue, targetCount }
    if (applyAll) {
      for (let m = 1; m <= 12; m++) {
        await this.prisma.salesGoal.upsert({
          where: { year_month_product: { year, month: m, product } },
          create: { year, month: m, product, ...data },
          update: data,
        })
      }
      return { ok: true, applied: 12 }
    }
    if (!month) throw new BadRequestException('Informe o mês ou applyAll')
    await this.prisma.salesGoal.upsert({
      where: { year_month_product: { year, month, product } },
      create: { year, month, product, ...data },
      update: data,
    })
    return { ok: true }
  }

  async getSalesByMonth(year: number, product?: string) {
    const start = new Date(year, 0, 1)
    const end = new Date(year + 1, 0, 1)
    // Fonte de verdade: cada ciclo de ClientPlan (não-cancelado) é uma venda,
    // datada pelo startDate. Isso captura clientes que entraram sem passar pelo
    // funil do CRM (ex: mentoria) e renovações/ciclos novos (cycleNumber >= 2),
    // que a antiga fonte (Client.closedAt/saleValue, 1 por cliente) não via.
    // Clientes em RECUPERAR/PERDIDO (churn/distrato) não contam como venda,
    // mesmo com plano ainda ACTIVE (mantido ativo para a cobrança do distrato).
    const plans = await this.prisma.clientPlan.findMany({
      where: {
        startDate: { gte: start, lt: end },
        status: { not: 'CANCELLED' },
        client: { leadStage: { notIn: ['RECUPERAR', 'PERDIDO'] } },
      },
      select: {
        value: true,
        startDate: true,
        cycleNumber: true,
        product: { select: { code: true } },
        client: { select: { companyName: true, salesRep: true } },
        payments: { where: { status: 'PAID', paidAt: { not: null } }, select: { value: true, paidAt: true } },
      },
      orderBy: { startDate: 'asc' },
    })

    // Cash collected: o que de fato entrou de cada venda no próprio mês da venda
    // (parcelas pagas com paidAt no mesmo mês/ano do startDate do plano).
    const collectedOf = (pl: (typeof plans)[number]) => pl.payments
      .filter(p => p.paidAt!.getFullYear() === pl.startDate.getFullYear() && p.paidAt!.getMonth() === pl.startDate.getMonth())
      .reduce((sum, p) => sum + Number(p.value), 0)

    // Totalizador por programa (sempre sobre o ano inteiro, independe do filtro)
    const progMap = new Map<string, { code: string; count: number; total: number }>()
    for (const pl of plans) {
      const code = pl.product.code
      const cur = progMap.get(code) ?? { code, count: 0, total: 0 }
      cur.count++
      cur.total += Number(pl.value ?? 0)
      progMap.set(code, cur)
    }
    const byProgram = [...progMap.values()].sort((a, b) => b.total - a.total)

    // Filtro por programa aplica só na visão mensal (barras/deals)
    const filtered = product ? plans.filter(pl => pl.product.code === product) : plans

    const months = Array.from({ length: 12 }, (_, m) => ({
      month: m + 1,
      label: new Date(year, m, 1).toLocaleString('pt-BR', { month: 'short' }),
      count: 0,
      total: 0,
      collected: 0,
      deals: [] as Array<{ companyName: string; value: number; collected: number; date: string; salesRep: string | null; product: string | null; productCode: string }>,
    }))

    for (const pl of filtered) {
      const m = pl.startDate.getMonth()
      const v = Number(pl.value ?? 0)
      const isRenewal = (pl.cycleNumber ?? 1) >= 2
      const collected = collectedOf(pl)
      months[m].count++
      months[m].total += v
      months[m].collected += collected
      months[m].deals.push({
        companyName: pl.client.companyName,
        value: v,
        collected,
        date: pl.startDate.toISOString(),
        salesRep: pl.client.salesRep,
        product: isRenewal ? `${pl.product.code} · renovação` : pl.product.code,
        productCode: pl.product.code,
      })
    }

    const totalYear = months.reduce((s, m) => s + m.total, 0)
    const countYear = months.reduce((s, m) => s + m.count, 0)
    const collectedYear = months.reduce((s, m) => s + m.collected, 0)
    return { year, months, totalYear, countYear, collectedYear, byProgram }
  }

  // Visão consolidada: por mês, o total (= soma dos programas) + o detalhamento
  // por programa (meta e vendido). O total do mês é a soma dos programas.
  async getGoalsOverview(year: number) {
    const start = new Date(year, 0, 1)
    const end = new Date(year + 1, 0, 1)
    const plans = await this.prisma.clientPlan.findMany({
      where: { startDate: { gte: start, lt: end }, status: { not: 'CANCELLED' }, client: { leadStage: { notIn: ['RECUPERAR', 'PERDIDO'] } } },
      select: { value: true, startDate: true, product: { select: { code: true } } },
    })
    const sold: Record<number, Record<string, { value: number; count: number }>> = {}
    for (let m = 1; m <= 12; m++) sold[m] = {}
    for (const pl of plans) {
      const m = pl.startDate.getMonth() + 1
      const code = pl.product.code
      const cur = sold[m][code] ?? { value: 0, count: 0 }
      cur.value += Number(pl.value ?? 0); cur.count++
      sold[m][code] = cur
    }
    // Metas por programa (exclui GERAL — no consolidado o total é a soma dos programas)
    const goals = await this.prisma.salesGoal.findMany({ where: { year, product: { not: 'GERAL' } } })
    const meta: Record<number, Record<string, { value: number; count: number }>> = {}
    for (let m = 1; m <= 12; m++) meta[m] = {}
    for (const g of goals) meta[g.month][g.product] = { value: Number(g.targetValue), count: g.targetCount }

    const months = Array.from({ length: 12 }, (_, i) => {
      const m = i + 1
      const codes = [...new Set([...Object.keys(sold[m]), ...Object.keys(meta[m])])]
      const byProgram = codes.map(product => ({
        product,
        metaValue: meta[m][product]?.value ?? 0,
        metaCount: meta[m][product]?.count ?? 0,
        soldValue: sold[m][product]?.value ?? 0,
        soldCount: sold[m][product]?.count ?? 0,
      })).sort((a, b) => b.metaValue - a.metaValue || b.soldValue - a.soldValue)
      return {
        month: m,
        metaValue: byProgram.reduce((s, p) => s + p.metaValue, 0),
        metaCount: byProgram.reduce((s, p) => s + p.metaCount, 0),
        soldValue: byProgram.reduce((s, p) => s + p.soldValue, 0),
        soldCount: byProgram.reduce((s, p) => s + p.soldCount, 0),
        byProgram,
      }
    })
    const yearTotal = {
      metaValue: months.reduce((s, m) => s + m.metaValue, 0),
      metaCount: months.reduce((s, m) => s + m.metaCount, 0),
      soldValue: months.reduce((s, m) => s + m.soldValue, 0),
      soldCount: months.reduce((s, m) => s + m.soldCount, 0),
    }
    return { year, months, yearTotal }
  }

  async createLead(dto: {
    companyName: string
    responsible: string
    phone?: string
    whatsapp?: string
    email?: string
    leadSource?: string
    salesRep?: string
    leadNotes?: string
    segment?: string
    selectedModules?: string
    estimatedRevenue?: string
    productInterest?: string
    suggestedProduct?: string
    cardResponsible?: string
    leadStage?: string
  }) {
    const { productInterest, leadStage, ...clientData } = dto
    if (productInterest && !clientData.suggestedProduct) {
      // Map productInterest (id) to product code
      const product = await this.prisma.product.findUnique({ where: { id: productInterest } })
      if (product) clientData.suggestedProduct = product.code
    }
    const client = await this.prisma.client.create({
      data: {
        ...clientData,
        status: 'PROSPECT',
        // cadastro manual entra em Novo, ou direto em "Leads Grupo" (quem entrou no grupo do WhatsApp)
        leadStage: leadStage === 'GRUPO' ? 'GRUPO' : 'NOVO',
        stageChangedAt: new Date(),
      },
    })

    await this.activityLog.log({
      clientId: client.id,
      entityType: 'CRM',
      entityId: client.id,
      action: 'LEAD_CREATED',
      description: `Lead ${client.companyName} criado`,
    })

    return client
  }

  /**
   * Captação PÚBLICA de lead por formulário de evento (masterclass etc).
   * Dedup leve por e-mail (exato) ou WhatsApp (como digitado) — enriquece o lead existente
   * sem rebaixar o estágio; senão cria um lead novo em NOVO com origem "evento".
   */
  async createEventLead(dto: {
    responsible: string; companyName?: string; whatsapp?: string; email?: string
    instagram?: string; segment?: string; estimatedRevenue?: string; notes?: string; eventName?: string; leadSource?: string
    material?: string
  }) {
    if (!dto.responsible?.trim()) throw new BadRequestException('Nome é obrigatório')
    const source = dto.leadSource?.trim() || 'evento'
    const email = dto.email?.trim().toLowerCase() || null
    const whatsapp = dto.whatsapp?.trim() || null
    const parts: string[] = []
    if (dto.eventName) parts.push(`Inscrição: ${dto.eventName}`)
    // CTA de post: qual material mandar (vem do link ?m= da página /material)
    const material = dto.material?.trim().slice(0, 120) || null
    if (material) parts.push(`Material: ${material}`)
    if (dto.instagram) parts.push(`Instagram: ${dto.instagram.trim().replace(/^@?/, '@')}`)
    if (dto.notes?.trim()) parts.push(dto.notes.trim())
    const note = parts.join(' · ')

    // dedup
    let existing = null as null | { id: string; companyName: string; leadStage: string | null; leadNotes: string | null; leadSource: string | null; segment: string | null; estimatedRevenue: string | null }
    if (email) existing = await this.prisma.client.findFirst({ where: { email }, select: { id: true, companyName: true, leadStage: true, leadNotes: true, leadSource: true, segment: true, estimatedRevenue: true } })
    if (!existing && whatsapp) {
      // telefone em qualquer formato: compara DDD + 8 últimos dígitos (o WhatsApp às vezes vem sem o 9)
      const key = (raw: string | null | undefined) => {
        let d = (raw ?? '').replace(/\D/g, '')
        if (d.startsWith('55') && d.length >= 12) d = d.slice(2)
        return d.length === 10 || d.length === 11 ? d.slice(0, 2) + d.slice(-8) : d
      }
      const k = key(whatsapp)
      if (k.length >= 10) {
        const last4 = k.slice(-4)
        const cands = await this.prisma.client.findMany({
          where: { OR: [{ whatsapp: { contains: last4 } }, { phone: { contains: last4 } }] },
          select: { id: true, companyName: true, leadStage: true, leadNotes: true, leadSource: true, segment: true, estimatedRevenue: true, whatsapp: true, phone: true },
          orderBy: { updatedAt: 'desc' },
        })
        const hit = cands.find(c => key(c.whatsapp) === k || key(c.phone) === k)
        if (hit) existing = hit
      }
    }

    if (existing) {
      await this.prisma.client.update({
        where: { id: existing.id },
        data: {
          leadSource: existing.leadSource ?? source,
          segment: existing.segment ?? (dto.segment?.trim() || null),
          estimatedRevenue: existing.estimatedRevenue ?? (dto.estimatedRevenue?.trim() || null),
          leadNotes: note ? (existing.leadNotes ? `${existing.leadNotes}\n${note}` : note) : existing.leadNotes,
          // pediu outro material: vale o mais recente e volta para "a enviar"
          ...(material ? { leadMaterial: material, materialSentAt: null } : {}),
        },
      })
      await this.activityLog.log({ clientId: existing.id, entityType: 'CRM', entityId: existing.id, action: 'EVENT_SIGNUP', description: `${existing.companyName} se inscreveu (${dto.eventName ?? 'evento'})` })
      return { ok: true, deduped: true }
    }

    const client = await this.prisma.client.create({
      data: {
        companyName: dto.companyName?.trim() || dto.responsible.trim(),
        responsible: dto.responsible.trim(),
        whatsapp,
        email,
        segment: dto.segment?.trim() || null,
        estimatedRevenue: dto.estimatedRevenue?.trim() || null,
        leadSource: source,
        leadNotes: note || null,
        leadMaterial: material,
        status: 'PROSPECT',
        leadStage: 'NOVO',
        stageChangedAt: new Date(),
      },
    })
    await this.activityLog.log({ clientId: client.id, entityType: 'CRM', entityId: client.id, action: 'EVENT_SIGNUP', description: `Lead ${client.companyName} inscrito (${dto.eventName ?? 'evento'})` })
    return { ok: true, deduped: false }
  }
}
