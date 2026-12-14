import { Body, Controller, Delete, Get, Headers, Logger, Param, Post, Query, UnauthorizedException } from '@nestjs/common'
import { timingSafeEqual } from 'crypto'
import { PrismaService } from '../../prisma/prisma.service'
import { GoogleCalendarService } from './google-calendar.service'
import { MeetingsService } from './meetings.service'
import { MENTORIA_SOURCE, MentoriaBridgeService, fromMentoriaStatus } from './mentoria-bridge.service'

const KIND_LABEL: Record<string, string> = { d1: 'D1', acompanhamento: 'Acompanhamento', encerramento: 'Encerramento' }

/**
 * Entrada do GOON Mentoria (servidor a servidor, sem login): encontro criado,
 * remarcado, cancelado ou excluído lá vira reunião aqui e vai para o Google.
 * Auth: Authorization: Bearer MENTORIA_SYNC_SECRET.
 */
@Controller('api/integrations/mentoria')
export class MentoriaController {
  private readonly log = new Logger('MentoriaController')
  constructor(private prisma: PrismaService, private meetings: MeetingsService, private gcal: GoogleCalendarService, private bridge: MentoriaBridgeService) {}

  private auth(header?: string) {
    const secret = process.env.MENTORIA_SYNC_SECRET
    const got = header?.replace(/^Bearer\s+/i, '') ?? ''
    if (!secret || got.length !== secret.length || !timingSafeEqual(Buffer.from(got), Buffer.from(secret))) {
      throw new UnauthorizedException()
    }
  }

  /** Agenda do GOON OS para o Calendário GOON do Mentoria (só leitura). Sem os encontros que vieram de lá. */
  @Get('agenda')
  async agenda(@Headers('authorization') authorization: string, @Query('from') from?: string, @Query('to') to?: string) {
    this.auth(authorization)
    const start = from && !Number.isNaN(Date.parse(from)) ? new Date(from) : new Date(Date.now() - 31 * 864e5)
    const end = to && !Number.isNaN(Date.parse(to)) ? new Date(to) : new Date(start.getTime() + 93 * 864e5)
    const rows = await this.prisma.meeting.findMany({
      where: { date: { gte: start, lt: end }, OR: [{ externalSource: null }, { externalSource: { not: MENTORIA_SOURCE } }] },
      select: { id: true, googleEventId: true, title: true, type: true, category: true, date: true, duration: true, status: true, mentorName: true, meetLink: true, client: { select: { companyName: true, responsible: true, whatsapp: true, phone: true } } },
      orderBy: { date: 'asc' },
      take: 1000,
    })
    // reunião em grupo: uma linha por cliente com o mesmo evento no Google -> um item só
    type Contact = { companyName: string | null; responsible: string | null; whatsapp: string | null; phone: string | null }
    const out = new Map<string, { id: string; title: string; type: string; category: string; date: string; duration: number; status: string; mentorName: string | null; meetLink: string | null; clients: string[]; contacts: Contact[] }>()
    for (const { client, date, googleEventId, ...m } of rows) {
      const key = googleEventId ?? m.id
      const cur = out.get(key) ?? out.set(key, { ...m, date: date.toISOString(), clients: [], contacts: [] }).get(key)!
      if (client) {
        if (client.companyName) cur.clients.push(client.companyName)
        cur.contacts.push(client)
      }
    }
    return [...out.values(), ...(await this.googleOnly(start, end))]
  }

  /**
   * Eventos marcados direto no Google (fora do GOON OS) nas agendas dos mentores cadastrados.
   * Sem os que já são reunião daqui (inclusive as do Mentoria). Falha de uma agenda não derruba as outras.
   */
  private async googleOnly(start: Date, end: Date) {
    if (!this.gcal.enabled) return []
    const [calendars, known] = await Promise.all([
      this.prisma.mentorCalendar.findMany({ where: { isActive: true }, select: { name: true, email: true } }),
      this.prisma.meeting.findMany({ where: { date: { gte: new Date(start.getTime() - 864e5), lt: new Date(end.getTime() + 864e5) }, googleEventId: { not: null } }, select: { googleEventId: true } }),
    ])
    const seen = new Set(known.map(k => k.googleEventId!))
    const lists = await Promise.all(
      calendars.map(c => this.gcal.events(c.email, start, end).then(evs => evs.map(e => ({ ...e, mentorName: c.name }))).catch(() => [])),
    )
    const items: { id: string; title: string; type: string; category: string; date: string; duration: number; status: string; mentorName: string; meetLink: string | null; clients: string[]; contacts: never[] }[] = []
    for (const e of lists.flat()) {
      // mesmo evento em duas agendas (mentores convidados): um item só
      if (seen.has(e.id) || e.allDay) continue
      seen.add(e.id)
      const t = e.title.toLowerCase()
      const category = /mentoria|acompanhamento|encontro/.test(t) ? 'MENTORIA' : /conversa|comercial|reuni[aã]o com|apresenta/.test(t) ? 'COMERCIAL' : 'OUTRO'
      items.push({ id: `google:${e.id}`, title: e.title, type: 'GOOGLE', category, date: new Date(e.start).toISOString(), duration: e.durationMin, status: 'SCHEDULED', mentorName: e.mentorName, meetLink: e.meetLink, clients: [], contacts: [] })
    }
    return items
  }

  @Post('meetings')
  async upsert(
    @Headers('authorization') authorization: string,
    @Body() dto: { externalId: string; tenantSlug: string; tenantName?: string | null; kind?: string; scheduledAt: string; status?: string; mentor?: string | null },
  ) {
    this.auth(authorization)
    if (!dto?.externalId || !dto.tenantSlug || !dto.scheduledAt) return { linked: false, error: 'dados incompletos' }

    // marca sem vínculo: liga pelo nome do cliente quando bate; senão a reunião sai sem cliente (o Meet e o Google saem igual)
    let link = await this.prisma.mentoriaTenantLink.findUnique({ where: { tenantSlug: dto.tenantSlug } })
    const tenantName = dto.tenantName?.trim() || dto.tenantSlug
    if (!link) {
      const match = await this.prisma.client.findMany({ where: { companyName: { equals: tenantName, mode: 'insensitive' } }, select: { id: true }, take: 2 })
      if (match.length === 1) {
        link = await this.prisma.mentoriaTenantLink.create({ data: { tenantSlug: dto.tenantSlug, tenantName, clientId: match[0].id } })
      }
    }
    const client = link ? await this.prisma.client.findUnique({ where: { id: link.clientId }, select: { companyName: true } }) : null

    // agenda: mentor da mentoria (se tiver agenda Google cadastrada), senão o padrão da marca
    const mentorCal = dto.mentor?.trim()
      ? await this.prisma.mentorCalendar.findFirst({ where: { name: { equals: dto.mentor.trim(), mode: 'insensitive' }, isActive: true } })
      : null
    const mentorName = mentorCal?.name ?? link?.mentorName ?? 'Giulliano'
    const status = fromMentoriaStatus(dto.status ?? 'agendado')
    const kind = dto.kind ?? 'acompanhamento'

    const existing = await this.prisma.meeting.findUnique({
      where: { externalSource_externalId: { externalSource: MENTORIA_SOURCE, externalId: dto.externalId } },
    })
    let id: string
    if (existing) {
      await this.meetings.update(existing.id, { date: dto.scheduledAt, mentorName, status }, { fromMentoria: true })
      id = existing.id
    } else {
      const created = await this.meetings.create({
        clientId: link?.clientId,
        title: `Mentoria - GOON & ${client?.companyName ?? link?.tenantName ?? tenantName}`,
        type: kind === 'd1' ? 'KICKOFF' : 'INDIVIDUAL',
        category: 'MENTORIA',
        date: dto.scheduledAt,
        duration: 120,
        mentorName,
        notes: `Encontro ${KIND_LABEL[kind] ?? kind} (GOON Mentoria)`,
        inviteClient: true, // a marca recebe o convite do Google com o Meet
      }, { fromMentoria: true })
      id = created!.id
      await this.prisma.meeting.update({ where: { id }, data: { externalSource: MENTORIA_SOURCE, externalId: dto.externalId } })
      if (status !== 'SCHEDULED') await this.meetings.update(id, { status }, { fromMentoria: true })
    }
    const m = await this.prisma.meeting.findUnique({ where: { id }, select: { id: true, meetLink: true, googleSyncError: true, mentorName: true } })
    return { linked: true, goonosMeetingId: m?.id, meetLink: m?.meetLink ?? null, mentor: m?.mentorName ?? null, error: m?.googleSyncError ?? null }
  }

  @Delete('meetings/:externalId')
  async remove(@Headers('authorization') authorization: string, @Param('externalId') externalId: string) {
    this.auth(authorization)
    const existing = await this.prisma.meeting.findUnique({
      where: { externalSource_externalId: { externalSource: MENTORIA_SOURCE, externalId } },
    })
    if (existing) await this.meetings.remove(existing.id, { fromMentoria: true })
    return { deleted: !!existing }
  }

  /**
   * Clientes ativos (contrato ativo no prazo, como o filtro "ativos" da aba Clientes) para o GOON 360
   * manter uma marca por cliente, mesmo sem integração. tenantSlug: marca ligada no GOON 360, se houver.
   */
  @Get('clients')
  async clients(@Headers('authorization') authorization: string) {
    this.auth(authorization)
    const now = new Date()
    const [rows, links] = await Promise.all([
      this.prisma.client.findMany({
        where: { plans: { some: { status: 'ACTIVE', OR: [{ endDate: { gte: now } }, { endDate: null }] } } },
        select: {
          id: true, companyName: true, tradeName: true, cnpj: true, responsible: true, whatsapp: true, phone: true, email: true, segment: true, standby: true, mentorshipEnded: true,
          plans: { where: { status: 'ACTIVE' }, orderBy: { startDate: 'desc' }, select: { startDate: true, endDate: true, product: { select: { name: true } }, mentors: { select: { mentorName: true } } } },
        },
        orderBy: { companyName: 'asc' },
      }),
      this.prisma.mentoriaTenantLink.findMany({ select: { tenantSlug: true, tenantName: true, clientId: true }, orderBy: { createdAt: 'asc' } }),
    ])
    // cliente com mais de uma marca ligada: vale a de nome mais parecido com o do cliente
    const compact = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '')
    const slugOf = new Map<string, string>()
    for (const c of rows) {
      const mine = links.filter(l => l.clientId === c.id)
      const name = compact(c.companyName)
      const best = mine.find(l => name.includes(compact(l.tenantName)) || compact(l.tenantName).includes(name)) ?? mine[0]
      if (best) slugOf.set(c.id, best.tenantSlug)
    }
    return rows.map(({ plans, ...c }) => ({
      ...c,
      tenantSlug: slugOf.get(c.id) ?? null,
      products: plans.map(p => p.product?.name).filter(Boolean),
      startDate: plans.map(p => p.startDate).filter(Boolean).sort((a, b) => +a! - +b!)[0] ?? null,
      endDate: plans.map(p => p.endDate).filter(Boolean).sort((a, b) => +b! - +a!)[0] ?? null,
      mentors: [...new Set(plans.flatMap(p => p.mentors.map(m => m.mentorName)).filter(n => n && !/^ex-/i.test(n)))],
    }))
  }

  /** Liga a marca do GOON 360 ao cliente daqui (a agenda passa a sair com o cliente certo). */
  @Post('links')
  async link(@Headers('authorization') authorization: string, @Body() dto: { tenantSlug: string; tenantName?: string | null; clientId: string }) {
    this.auth(authorization)
    if (!dto?.tenantSlug || !dto.clientId) return { linked: false }
    const client = await this.prisma.client.findUnique({ where: { id: dto.clientId }, select: { id: true, companyName: true } })
    if (!client) return { linked: false }
    await this.prisma.mentoriaTenantLink.upsert({
      where: { tenantSlug: dto.tenantSlug },
      create: { tenantSlug: dto.tenantSlug, tenantName: dto.tenantName?.trim() || client.companyName, clientId: client.id },
      update: { clientId: client.id, ...(dto.tenantName?.trim() ? { tenantName: dto.tenantName.trim() } : {}) },
    })
    return { linked: true }
  }

  /**
   * Transcrição de um encontro, para o GOON 360 registrar sem upload. ref: id do encontro lá (espelhado aqui)
   * ou "google:<id do evento>" (evento marcado direto no Google: procura nas agendas dos mentores).
   */
  @Get('meetings/:ref/transcript')
  async transcript(@Headers('authorization') authorization: string, @Param('ref') ref: string) {
    this.auth(authorization)
    return this.findTranscript(ref)
  }

  /**
   * Motor de transcrições (cron do Vercel): pergunta ao GOON 360 quais encontros já passaram sem transcrição,
   * busca o documento anexado ao evento do Google e entrega lá. Sem achar, tenta de novo na próxima rodada
   * (o GOON 360 só lista os dos últimos 14 dias). Auth: Bearer CRON_SECRET (o Vercel manda no cron).
   */
  @Get('cron/transcripts')
  async cronTranscripts(@Headers('authorization') authorization: string) {
    const secret = process.env.CRON_SECRET
    const got = authorization?.replace(/^Bearer\s+/i, '') ?? ''
    if (!secret || got.length !== secret.length || !timingSafeEqual(Buffer.from(got), Buffer.from(secret))) {
      throw new UnauthorizedException()
    }
    if (!this.bridge.enabled || !this.gcal.enabled) return { skipped: 'integração desligada' }
    const items = await this.bridge.pendingTranscripts()
    const started = Date.now()
    const out = { pending: items.length, delivered: 0, missing: 0, errors: [] as string[] }
    for (const it of items) {
      // a função tem 60s: para antes e deixa o resto para a próxima rodada
      if (Date.now() - started > 45_000) break
      try {
        const r = await this.findTranscript(it.ref)
        if (!r.ok) { out.missing++; continue }
        await this.bridge.deliverTranscript(it.id, r.text, r.kind)
        out.delivered++
      } catch (e) {
        out.errors.push(`${it.id}: ${(e as Error).message}`)
      }
    }
    if (out.delivered || out.errors.length) this.log.log(`transcrições: ${JSON.stringify(out)}`)
    return out
  }

  private async findTranscript(ref: string): Promise<{ ok: true; kind: string; title: string; text: string } | { ok: false; reason: string }> {
    if (!this.gcal.enabled) return { ok: false, reason: 'Google Agenda não configurado no GOON OS.' }
    let pairs: { calendar: string; eventId: string }[] = []
    if (ref.startsWith('google:')) {
      const cals = await this.prisma.mentorCalendar.findMany({ where: { isActive: true }, select: { email: true } })
      pairs = cals.map(c => ({ calendar: c.email, eventId: ref.slice(7) }))
    } else {
      const m = await this.prisma.meeting.findFirst({
        where: { OR: [{ externalSource: MENTORIA_SOURCE, externalId: ref }, { id: ref }] },
        select: { googleEventId: true, googleCalendar: true },
      })
      if (m?.googleEventId && m.googleCalendar) pairs = [{ calendar: m.googleCalendar, eventId: m.googleEventId }]
    }
    if (!pairs.length) return { ok: false, reason: 'Reunião sem evento no Google Agenda.' }
    let lastError: string | null = null
    for (const p of pairs) {
      try {
        const doc = await this.gcal.meetingDoc(p.calendar, p.eventId)
        if (doc) return { ok: true, ...doc }
      } catch (e) {
        lastError = (e as Error).message
      }
    }
    if (lastError && /Drive|unauthorized|invalid_grant|403/i.test(lastError)) return { ok: false, reason: 'Sem permissão para ler o Drive (autorize drive.readonly na delegação do Google Admin).' }
    return { ok: false, reason: 'A transcrição e as anotações ainda não estão anexadas ao evento.' }
  }
}
