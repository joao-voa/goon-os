// Commission closing rule
export const COMMISSION_CUTOFF_DAY = 2
export const COMMISSION_PAYMENT_DAY = 10

// Tax rate on revenue
export const TAX_RATE = 0.06 // 6%

// Victor Fraga (comercial): 5% do cash collected LÍQUIDO (após o imposto de 6%) de cada cliente NOVO fechado a partir de 16/11/2026,
// só enquanto estiver na operação. Renovação não conta. Ao sair, preencher `end` (e apagar os
// repasses previstos dele com vencimento depois da saída).
// saiu da operação em 09/12/2026: venda fechada depois disso não gera split dele
export const VICTOR_FRAGA = { name: 'Victor Fraga', percent: 0.05, start: new Date('2026-11-16T00:00:00Z'), end: new Date('2026-12-08T23:59:59-03:00') as Date | null }

export function getNextCommissionPaymentDate(now: Date): Date {
  const day = now.getDate()
  const month = now.getMonth()
  const year = now.getFullYear()

  if (day <= COMMISSION_CUTOFF_DAY) {
    return new Date(year, month, COMMISSION_PAYMENT_DAY)
  }
  return new Date(year, month + 1, COMMISSION_PAYMENT_DAY)
}

export function getNextClosingCutoff(now: Date): Date {
  const day = now.getDate()
  const month = now.getMonth()
  const year = now.getFullYear()

  if (day <= COMMISSION_CUTOFF_DAY) {
    return new Date(year, month, COMMISSION_CUTOFF_DAY, 23, 59, 59)
  }
  return new Date(year, month + 1, COMMISSION_CUTOFF_DAY, 23, 59, 59)
}

/**
 * Cliente em carteira de cobrança / recuperação de crédito:
 * leadStage RECUPERAR, ou tem alguma parcela marcada na carteira (inCarteira).
 * Parcelas FUTURAS (PENDING) desses clientes não entram no fluxo nem nos
 * indicadores de "a receber" — receita incerta. Fragmento de where Prisma
 * que EXCLUI esses clientes (usar em agregações de PENDING).
 */
export const NOT_CARTEIRA_CLIENT_FILTER = {
  client: {
    leadStage: { notIn: ['RECUPERAR', 'PERDIDO'] as string[] },
    payments: { none: { inCarteira: true } },
    standby: false,
  },
}

/**
 * Cliente em STANDBY: todas as parcelas ainda não pagas ficam congeladas.
 * Não entram em fluxo, recebíveis, comissões, splits de mentores nem impostos.
 * Parcelas já pagas continuam no histórico. Usar como `NOT: STANDBY_FROZEN_PAYMENT`.
 */
export const UNPAID_STATUSES = ['PENDING', 'OVERDUE', 'SCHEDULED'] as string[]
export const STANDBY_FROZEN_PAYMENT = {
  status: { in: UNPAID_STATUSES },
  client: { standby: true },
}
/** Comissão congelada: ainda pendente, de cliente em standby. Usar como `NOT: STANDBY_FROZEN_COMMISSION`. */
export const STANDBY_FROZEN_COMMISSION = {
  status: 'PENDING',
  client: { standby: true },
}

/**
 * Despesas ligadas às parcelas de um cliente: repasse de mentoria, imposto 6% e
 * comissão lançados por parcela. Só se ligam ao cliente pela descrição:
 *   "Mentoria <Nome> — <cliente> (<produto>) parcela N"
 *   "Imposto 6% — <cliente> P1" · "Comissao <quem> — <cliente> P2"
 */
export const PARCEL_LINKED_CATEGORIES = ['MENTORIA', 'IMPOSTOS', 'COMISSAO']
export const parcelExpenseMarkers = (companyName: string) => [`— ${companyName} (`, `— ${companyName} P`]

/** Despesa ainda não paga ligada a parcela de algum dos clientes dados (ex.: clientes em standby). */
export function mentorExpenseOfClients(companyNames: string[]) {
  // marcador inteiro em minúsculas (o " P" do imposto também), comparado com a descrição em minúsculas
  const markers = companyNames.filter(Boolean).flatMap(n => parcelExpenseMarkers(n).map(m => m.toLowerCase()))
  return (e: { category: string; status: string; description: string }) =>
    markers.length > 0 && PARCEL_LINKED_CATEGORIES.includes(e.category) && e.status !== 'PAGO' &&
    markers.some(m => e.description.toLowerCase().includes(m))
}

/**
 * Faixas de datas de um filtro de período: ano inteiro, ou só os meses escolhidos (1-12).
 * Sem ano = null (sem recorte). Usar com `inRanges(campo, faixas)` num where do Prisma.
 */
export function periodRanges(year?: number, months: number[] = []) {
  if (!year) return null
  const ms = months.filter(m => m >= 1 && m <= 12)
  if (ms.length === 0) return [{ gte: new Date(Date.UTC(year, 0, 1)), lt: new Date(Date.UTC(year + 1, 0, 1)) }]
  return ms.map(m => ({ gte: new Date(Date.UTC(year, m - 1, 1)), lt: new Date(Date.UTC(year, m, 1)) }))
}
export const inRanges = (field: string, ranges: Array<{ gte: Date; lt: Date }> | null) =>
  ranges ? { OR: ranges.map(r => ({ [field]: r })) } : {}
export const parseMonths = (v?: string) => (v ?? '').split(',').map(x => parseInt(x, 10)).filter(m => m >= 1 && m <= 12)
