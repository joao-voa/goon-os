# GOON OS — Documentação do Projeto

Sistema de gestão empresarial da **GOON** (agência AURA 360). Cobre CRM/funil de
vendas, clientes e planos, financeiro (pagamentos, comissões, despesas, fluxo de
caixa), contratos, mentoria e agenda.

---

## 1. Stack & Estrutura

Monorepo **Turborepo** com dois apps:

| App | Stack | Papel |
|-----|-------|-------|
| `apps/api` | **NestJS 11** + **Prisma 6** (`@prisma/client`) | API REST |
| `apps/web` | **Next.js 16** (App Router) + **React 19** + TypeScript 5.7 | Front dashboard |

- **Banco:** PostgreSQL no **Neon** (serverless).
- **Prisma sem engine nativo:** usa `driverAdapters` + `queryCompiler` (WASM) via
  `@prisma/adapter-neon` (`PrismaNeon` + `neonConfig.webSocketConstructor = ws`),
  conexão por HTTP/WS na **porta 443**. Não voltar pro engine binário (quebrava no
  serverless do Vercel). Bônus: scripts locais conectam ao Neon de qualquer rede.
- **DnD do kanban:** `@dnd-kit/core` + `@dnd-kit/sortable`.

### Rodar scripts pontuais no banco
Rodar **de dentro de `apps/api`** com `npx tsx`, instanciando o Prisma via adapter Neon:
```ts
import { PrismaClient } from '@prisma/client'
import { PrismaNeon } from '@prisma/adapter-neon'
import { neonConfig } from '@neondatabase/serverless'
import ws from 'ws'; import 'dotenv/config'
neonConfig.webSocketConstructor = ws
const p = new PrismaClient({ adapter: new PrismaNeon({ connectionString: process.env.DATABASE_URL }) })
```

---

## 2. Deploy (tudo no Vercel, team `joao-voas-projects`)

| Projeto Vercel | URL | Notas |
|---|---|---|
| **goon-os-web** | goon-os-web.vercel.app | Auto-deploy no push da `main` (root `apps/web`) |
| **goon-os-api** | goon-os-api.vercel.app | Serverless via `apps/api/api/index.ts` + `vercel.json` (rewrite `/(.*) → /api`), auto-deploy no push da `main` (root `apps/api`). Build usa `npx prisma generate`. |

- **Web → API:** env `NEXT_PUBLIC_API_URL` = `https://goon-os-api.vercel.app` (inlined no build → trocar exige redeploy do web).
- **Deploy manual por CLI de dentro de `apps/api` NÃO funciona** (root dir duplica o path). Usar `git push`.
- Alterações **só de dados** (scripts no Neon) valem na hora, sem deploy.
- **Render é do ImobiSaaS, NÃO do GOON.**

⚠️ **Nunca** usar `prisma db push --force-reset/--accept-data-loss` em banco com dados.
Mudanças de schema aditivas: `npx prisma db push --skip-generate` + `npx prisma generate`.

---

## 3. Modelo de Dados (Prisma — `apps/api/prisma/schema.prisma`)

Principais models:

- **User** — acesso. `role` (admin/gestao/comercial/analitico), `allowedModules`
  (JSON array de paths, ex: `["/crm"]`), `isActive`, `mustChangePassword`.
- **Client** — lead **e** cliente (mesma tabela). Campos de CRM (`leadStage`,
  `leadSource`, `salesRep`, `cardResponsible`, `saleValue`…), fiscais (`cnpj`,
  `responsible`, endereço), flags (`hasContract`, `isClientActive`,
  `mentorshipEnded`), `kanbanOrder` (ordem manual no kanban). CNPJ é `@unique`.
- **ClientDocument** — documentos anexados ao cliente (ex: contrato assinado).
  Arquivo em **base64** no campo `data @db.Text` (sem storage externo). `type`
  (SIGNED_CONTRACT/OTHER). Fonte de verdade do `hasContract`.
- **ClientPlan** — plano contratado. **É a fonte de verdade de VENDAS.** `value`,
  `paymentType`, `installments`, `cycleDuration`, `cycleNumber` (renovação ≥2),
  `startDate`/`endDate`, `paymentDay`, `status` (ACTIVE/CANCELLED/COMPLETED).
- **PlanMentor** — splits por plano (`mentorName`, `value` = **total** do split ao
  longo do contrato; realização é **mês a mês** conforme as parcelas caem).
- **Payment** — parcelas. `installment`/`totalInstallments`, `value`, `dueDate`,
  `status` (PENDING/PAID/OVERDUE/CANCELLED/SCHEDULED), `paidValue`, `inCarteira`
  (carteira de cobrança), `observation`.
- **Contract** — contrato gerado (`templateType`, `dynamicFields` JSON, PDF/DOCX,
  `isSigned`). Templates: GE/GI/GS.
- **Commission**, **Expense**, **Onboarding**, **Pendency**, **ActivityLog**,
  **AuditLog**, **Meeting**, **Task**, **LeadInteraction**.
- Mentoria: **MenteeProfile**, **SessionCaseStudy**, **MonthlyMetric**,
  **ActionItem**, **FlowTemplate**.
- **Person** / **PersonTransaction** — contas de pessoas (person-accounts).

### Produtos (Product.code)
`GE` GOON ELITE · `GI` GOON INFINITY · `TTS` TIK TOK SCALE · `TTSG` TIKTOK SCALE GRUPO · `GA` GOON ADVISOR · `GS` GOON SCALE · `AURA` Consultoria AURA 360.

---

## 4. Módulos

**API** (`apps/api/src/modules`): activity-log, admin, audit, cashflow, clients,
commissions, contracts, crm, dashboard, expenses, meetings, mentorship, onboarding,
payments, pendencies, person-accounts, plans, products, tasks.

**Web** (`apps/web/src/app/(dashboard)`): home, crm, clients, sales, contracts,
payments, commissions, expenses, cashflow, products, onboarding, tasks, agenda,
pendencies, mentorship, person-accounts, admin, audit.

---

## 5. Regras de Negócio & Convenções

### Vendas
- **Fonte de verdade = `ClientPlan`**: cada ciclo não-cancelado é uma venda, datada
  pelo `startDate`; valor = `plan.value`. Renovações (`cycleNumber ≥ 2`) contam como
  venda nova. Clientes em **RECUPERAR/PERDIDO** e planos CANCELLED ficam de fora.
- Endpoint `GET /api/crm/sales-by-month?year=&product=` retorna meses + `byProgram`
  (totalizador por programa: valor e quantidade). Tela `/sales` tem filtro por
  programa (acesso só do dono — `canSeeSales`).

### Pipeline do CRM (kanban)
Ordem: **Leads Grupo (GRUPO) → Novo (NOVO) → Em Contato (FUP) → Agendado (REUNIAO_AGENDADA) →
Em Negociação (EM_NEGOCIACAO) → Repescagem (REPESCAGEM) → Perdido (PERDIDO) →
Ganho (FECHADO)**. Códigos internos preservados (FECHADO = venda ganha) pra não
quebrar closeDeal/vendas/comissões. Arrastar pra "Ganho" abre o fluxo de fechamento.
Kanban tem ordenação manual (`kanbanOrder`) via `PATCH /api/crm/reorder`.
**Leads Grupo (GRUPO)**: quem entrou no grupo do WhatsApp (origem `grupo_whatsapp`), antes de virar lead trabalhado.
Fica fora do funil cumulativo (`CrmService.PIPE` começa em NOVO). Cadastro manual pode escolher a etapa Novo ou Leads Grupo
(no Grupo basta o nome). Entrada mais fácil (prints do grupo) ainda a decidir.

### TikTok Scale (produto novo)
Padrão: **venda = 2 meses garantidos = 2× R$2.500 = R$5.000**. Estrutura:
**adesão** (paga na entrada) + **1ª mensalidade** (~1 mês depois, no dia de
vencimento) + vigência de **2 meses** (cancelamento com **30 dias** de antecedência).
Sem renovação automática (confirmar a cada ciclo).

### Splits de mentores (GI/TTS a partir de 08/08/2026)
Sobre o valor do plano: **imposto 6%** → líquido = `valor × 0,94`; **João 10% do
líquido** (`valor × 0,094`); resto **50% Ex-mentora / 50% Giulliano** (`valor × 0,423`
cada) — **até 30/09/2026**. Guardado como total no `PlanMentor`, realizado **mês a mês**.
Fernando Vaz foi **removido** dos splits e das despesas de mentoria a partir de 08/08.

**Ex-mentora saiu da operação em 01/10/2026.** Nada é repassado a ela em parcelas
com vencimento ≥ 01/10: a fatia dela vai pro **Giulliano** (split novo: imposto 6% →
João 10% do líquido → resto 100% Giulliano). O `PlanMentor` dela fica intacto (histórico);
o corte é feito em código (`EX_MENTORA_EXIT` em `plans.service.getAllMentors`) e nas despesas
MENTORIA (renomeadas pra Giulliano). Despesas comuns: **não são mais descontadas** do repasse do Giulliano a partir de out/26
(`PartnerCashflow`, `custoOut = 0`). Mentorias TTS/TTSG passam a ser conduzidas pelo Giulliano.
Regra do que ela recebeu: **parcela que o cliente pagou (antes de 01/10) = repasse pago a ela;
parcela que o cliente não pagou = ela não recebe** (fatia vai pro Giulliano). Conta corrente dela zerada.

### Repasse por parcela no fluxo dos sócios (corrigido 22/12/2026)
- `plans.service.getAllMentors`: fatia de cada parcela = parcela × (valor do split / valor do plano). Antes dividia pela
  soma de todas as parcelas, inclusive canceladas e as de renovação TTS, e o repasse saía menor (StartCBO R$ 100,71 em
  vez de R$ 470; ARY NARAH e Barrière R$ 402,86 e R$ 805,71 em vez de R$ 470 e R$ 940). Bate com as despesas MENTORIA.

### Carteira de cobrança (churn) — códigos de parcela
- **98/98** = parcela **futura** de cliente em churn.
- **99/99** = parcela **antiga não paga**.
- Todas com `inCarteira = true` → saem do fluxo futuro e dos recebíveis.
- **Sem imposto futuro em carteira:** parcela em carteira não gera despesa de imposto 6% (nem fica imposto em aberto dela). Se o cliente pagar uma parcela da carteira, aí sim lança o imposto daquela parcela.
- Filtro `NOT_CARTEIRA_CLIENT_FILTER` (`apps/api/src/shared/constants.ts`) exclui
  `leadStage RECUPERAR/PERDIDO` **ou** cliente com qualquer parcela `inCarteira`.

### Entradas e Saídas (Financeiro)
- Abas renomeadas: **Entradas** (antes Pagamentos, `/payments`) e **Saídas** (antes Despesas, `/expenses`).
- **Carregar o que ficou em aberto:** ao ver o período que inclui hoje, entra também o que venceu antes e não foi
  baixado (parcela PENDING/OVERDUE fora da carteira; saída != PAGO), marcado "de out, em aberto/sem baixa".
  Fluxo de caixa e Saídas usam o mesmo corte de standby (`mentorExpenseOfClients`; o marcador " P" do imposto era
  comparado em maiúscula e deixava passar imposto de cliente em standby, corrigido 25/11).
  Saídas: filtro de status "Sem baixa (em aberto)" (`status=ABERTO`) e "Sem baixa de meses anteriores" (`status=ANTERIORES`,
  "Vencidas sem baixa (até hoje)" (`status=VENCIDAS`, mesmo corte e número do fluxo de caixa; é o card vermelho
  clicável, com a quebra "N de meses anteriores · N deste mês").

### Cliente em standby
`Client.standby` (+ `standbyAt`), ligado/desligado em Financeiro > Pagamentos (botão Standby/Reativar).
Parcelas **não pagas** do cliente ficam congeladas: fora de fluxo, KPIs, recebíveis, comissões
pendentes, splits de mentores (getAllMentors), conta de pessoas e despesas MENTORIA não pagas.
Parcelas pagas seguem no histórico. Filtros em `shared/constants.ts` (`STANDBY_FROZEN_PAYMENT`,
`STANDBY_FROZEN_COMMISSION`, `mentorExpenseOfClients`).

### Datas (bug D-1 resolvido)
Datas de dia-cheio (vencimento/vigência) são salvas em **UTC meia-noite**. Exibição
**sempre com `timeZone: 'UTC'`** (helper `fmtDate` em `apps/web/src/lib/format.ts` e
demais telas) pra não aparecer 1 dia antes no fuso do Brasil. Timestamps reais de
reunião ficam em horário **local**.

### Dedup de leads (sync de planilhas)
`syncFromSheets` normaliza **telefone (dígitos), nome (sem acento/espaço/caixa) e
email (minúsculo)** e compara contra **todos os stages** (inclusive PERDIDO) → evita
duplicata e re-entrada de perdido como novo. Criação manual de lead **não** dedupa.

### Documentos / contratos
Contrato assinado é anexado na ficha do cliente (aba Contrato → Documentos), guardado
em base64 no banco. Limite **~3MB** por arquivo pela tela (teto de body do serverless
Vercel = 4,5MB; body limit subido pra 5MB). Aba **Contratos** tem visão "Por Cliente"
(lista + download) e "Contratos Gerados" (geração por template GE/GI/GS).

### Comissões / Mentoria (regras GOON)
- Comissão: **10%** pro "Time de Vendas" (Serginho divide internamente); desconta dos
  mentores (Giulliano absorve).
- **João Afonso**: 10% do líquido de **tudo que fecha** (cliente novo e renovação). O `closeDeal` cria o split e os repasses por parcela sozinho (se o plano ainda não tiver o João).
- **Victor Fraga** (comercial): 5% do **cash collected líquido** (parcela × 0,94, após o imposto) dos clientes **novos** fechados a partir de 16/11/2026, enquanto estiver na operação. Renovação não conta (ex.: ORDO). Split `PlanMentor` + despesas MENTORIA "Mentoria Victor Fraga — ..." por parcela; criado sozinho no `closeDeal` (`VICTOR_FRAGA` em `shared/constants.ts`). **Saiu da operação em 09/12/2026** (`end` preenchido): vendas a partir de 09/12 não geram split; repasses previstos com vencimento a partir de 09/12 foram apagados e os splits (BULLS R$ 470, Hellik R$ 225,50) ficaram só com o que ele já tinha ganho. Onde o Giulliano tem split, o 5% sai da parte dele. Venda paga adiantada/à vista (ex.: cartão): o repasse do Victor é parcelado pelos meses do contrato (ex.: Hellik 6x). Splits por
  cliente variam (Kan House 66/33 Ex-mentora/Giu sem João; Ary Narah/Star Shop com João).
- Mentoria: GE individual+grupo, GI só grupo, TTS/AURA individual.

### Acesso
- **Trava de login** (`auth.service.ts`): conta os 401 de `POST /api/auth/login` que a auditoria grava. 5 erros no mesmo
  e-mail (desde o último acerto) ou 20 do mesmo IP em 15 min = HTTP 429 por 15 min. Usuário com `isActive=false` não
  entra e perde o acesso na hora (o `JwtStrategy.validate` confere `isActive` a cada request).
- Rota bloqueada por `allowedModules` (JSON no User). Ex: usuário só-CRM =
  `allowedModules: ["/crm"]`, role `comercial`. Senha padrão nova conta: `aura360`
  (troca no 1º login) salvo se definida explícita.
- Tela de **Vendas** é exclusiva do dono (`canSeeSales`).

### Google Agenda (Workspace)
- Conta de serviço com **delegação em todo o domínio**: o GOON escreve direto na agenda do
  mentor (subject = e-mail dele). Credencial em `GOOGLE_SERVICE_ACCOUNT_JSON` (Vercel, projeto
  goon-os-api; JSON puro ou base64). Sem ela, a integração fica desligada e nada quebra.
- Mentor -> e-mail em `MentorCalendar` (name = como aparece em `Meeting.mentorName`). Tela:
  Agenda > "Agendas Google".
- Criar/editar/trocar mentor/cancelar/reagendar/excluir reunião espelha no Google
  (`MeetingsService.syncToGoogle`). Erro do Google não derruba: vai para `googleSyncError`.
- Reunião em grupo = 1 evento; todas as linhas guardam o mesmo `googleEventId`.
- Convite ao cliente (`inviteClient`) manda e-mail com link do Meet. Reunião passada não vira evento.
- E-mails extras convidados em `Meeting.guestEmails` (sócios, time do cliente). D0 do onboarding usa só essa lista
  (pré-preenchida com o e-mail do cadastro e os dos dados do contrato) e pode ser editada depois ("E-mails do D0").
- **GOON Mentoria** (app separado, ~/Desktop/GOONMENTORIA): agendas conversam nos dois sentidos.
  Marca (tenant slug) ↔ cliente em `MentoriaTenantLink` (com mentor padrão da agenda). Entrada:
  `POST/DELETE /api/integrations/mentoria/meetings` (Bearer `MENTORIA_SYNC_SECRET`, sem login).
  Saída: `MentoriaBridgeService` chama `{MENTORIA_API_URL}/api/integrations/goonos/meetings`.
  Só mentoria individual (não GRUPO). `Meeting.externalSource/externalId` = encontro de lá.
  Mudança vinda de lá usa `{ fromMentoria: true }` para não voltar (evita loop).

### D0 e D1 no checklist do onboarding
- **D0** = reunião de onboarding (`Meeting.type = ONBOARDING`, 1h, só GOON OS + Google; aparece na agenda do GOON 360
  pelo `GET /api/integrations/mentoria/agenda`). **D1** = diagnóstico (`type KICKOFF`, também DIAGNOSTICO/PLANO_VOO; 2h).
- D1 marcada no card vai para o Advisor da marca no GOON 360 (`MentoriaBridgeService.push`: KICKOFF = kind d1) se o
  cliente tiver `MentoriaTenantLink`; a D1 marcada no GOON 360 chega aqui como KICKOFF. O item mostra data e estado
  (agendada / falta registrar / realizada · 360 quando veio de lá). Realizada vem do status DONE (sincronizado com o 360).
- D1 em 3 itens: **D1 agendada** (auto: existe a reunião), **D1 diagnóstico e plano de voo** (à mão) e **D1 reunião
  realizada** (auto: reunião DONE). Cliente antigo sem diagnóstico (`skip_d1` no GOON 360): marcar os itens à mão.

### Contrato a partir do modelo (onboarding)
- Modelos .docx por programa em `ContractTemplate` (code = GE, GI, TTS…; .docx em base64), com 15 campos `{{CAMPO}}`
  (CAMPOS_MODELOS_GOON.csv): RAZAO_SOCIAL, NOME_FANTASIA, CNPJ, ENDERECO, REPRESENTANTE, CPF, EMAIL, TELEFONE, CICLO,
  CICLO_CURTO, DATA_INICIO, VALOR_TOTAL, RESUMO_PAGAMENTO, CONDICAO_PAGAMENTO (minúscula no início, ponto no fim), DATA_ASSINATURA.
- Card do onboarding, item "Contrato elaborado" → "gerar": sugere os campos (dados colados + cadastro + plano/parcelas),
  revisa, **"Ver PDF"** e **"Enviar para assinatura"** (`POST /api/onboarding/:id/contract/send`): gera o .docx, converte
  em **PDF** no servidor e manda o PDF pra ClickSign. Assinam: o representante do cliente (REPRESENTANTE + EMAIL) e a
  GOON (`GOON_SIGNER` na tela: Giulliano Puga, giullianopuga11@gmail.com, e-mail da conta ClickSign). O contrato fecha quando todos assinam. Nada é baixado. O PDF enviado
  fica nos documentos do cliente (`CONTRACT_SENT`, "Enviado para assinatura - ..."); o assinado entra como `SIGNED_CONTRACT`.
  Caso fora do padrão: "baixar Word", ajustar, e "enviar PDF ajustado" (upload manual aceita só PDF).
  Modelo novo/atualizado sobe pela própria tela ("trocar modelo"). Mandar .docx direto pra ClickSign desconfigura
  (fontes): por isso a conversão é nossa.
- **Condições do contrato** na tela (prazo, início, forma Boleto/PIX/Cartão, parcelas com entrada e valores/datas
  livres, "gerar parcelas iguais"): vêm do plano (`terms` no draft) e refazem CICLO, CICLO_CURTO, DATA_INICIO,
  VALOR_TOTAL, RESUMO_PAGAMENTO e CONDICAO_PAGAMENTO (`apps/web/src/lib/contract-terms.ts`; parcelas diferentes saem
  listadas "valor em data; ..."). Mexer aqui muda só o contrato, **não** o plano/parcelas do financeiro.
- Conversão .docx → PDF em `onboarding/docx-pdf.ts`: Chromium (`@sparticuz/chromium` no Vercel, Chrome local no Mac) +
  `docx-preview` (usa as fontes embutidas no .docx), A4, margens 20mm, rodapé com o nome do programa e "página / total".
  Os arquivos de execução (Chromium, docx-preview.min.js, jszip.min.js) são copiados para `apps/api/vendor` por
  `scripts/copy-vendor.js` no build (`vercel.json` buildCommand) e entram na função por `includeFiles` `vendor/**`; função
  com 2048MB/60s. Local: rodar `node scripts/copy-vendor.js` uma vez (vendor/ fica fora do git).
- Preenchimento em `onboarding/contract-fill.ts` (jszip; troca no corpo, cabeçalhos e rodapés; valor por extenso).

### Assinatura pela ClickSign (onboarding)
- No card do onboarding, item "Contrato enviado para assinatura" → botão ClickSign: sobe o contrato (só PDF,
  até 3MB), signatários (nome e sobrenome + e-mail) e envia (API v3: envelope → documento → signatários com
  requisitos "agree/sign" + "provide_evidence/email" → status running → POST notifications, sem isso o e-mail não sai). Guarda em `Onboarding.signEnvelopeId/signStatus`
  e `signSigners` = { provider, documentId, signers }.
- Webhook `POST /api/integrations/clicksign/webhook`, conferido por HMAC (`Content-Hmac: sha256=...` sobre o corpo cru;
  `rawBody: true` no NestFactory). document_closed/auto_close = baixa o PDF assinado (link vale 5 min), anexa em
  `ClientDocument` (SIGNED_CONTRACT) e marca "Contrato assinado". Botão ↻ consulta na mão (a ClickSign proíbe polling automático).
- Quem já assinou: evento `sign` do webhook (e o ↻) leem os eventos do documento e gravam `signedAt` em
  `signSigners.signers`. Cliente assinou e a GOON (`GOON_SIGNER`) não: faixa âmbar no topo do Onboarding
  "Falta a assinatura da GOON" + botão "Assinar na ClickSign" no card.
- Variáveis (Vercel goon-os-api): `CLICKSIGN_ACCESS_TOKEN`, `CLICKSIGN_ENV` (sandbox|prod), `CLICKSIGN_WEBHOOK_SECRET`.
  Sem o token, desligado. DocuSign foi descartado (plano Standard sem API).

---

### Mudou o vencimento da parcela → repasses acompanham
- `PaymentsService.update` com `dueDate` novo chama `moveLinkedExpenses`: saídas MENTORIA/COMISSAO sem baixa
  "— Cliente (PRODUTO) parcela N" vão para a nova data. Impostos não (ficam no dia 10 por convenção). Se o cliente tem
  duas parcelas com o mesmo número (outro ciclo, ex.: ORDO), não mexe (ambíguo). Já pagos ficam como estão.

### Tabelas
- **Toda tabela de valores tem totalizador embaixo** (pedido do João): soma da lista inteira filtrada, não só da página.
  Entradas/Saídas: `totals { value, paid, open }` no `findAll` + `<tfoot>`.

### GPT personalizado (ChatGPT Actions)
- `apps/api/src/modules/gpt`: só leitura, header `X-API-Key` = `GPT_API_KEY` (Vercel goon-os-api). Sem a variável, 401.
- Endpoints `/api/gpt/`: resumo, vendas, fluxo, entradas, saidas, clientes, crm, onboarding. Especificação pública em
  `/api/gpt/openapi.json` (importar no GPT). Sem CPF/CNPJ/e-mail/telefone; e-mail digitado em campo de nome vira "(e-mail oculto)".
- Mesmos cortes das telas: repasse do Giulliano fora das saídas; atrasados iguais ao fluxo de caixa (sem standby/carteira).

## 6. Endpoints úteis

- `GET /api/crm/pipeline` — leads do kanban (ordenados por `kanbanOrder`).
- `PATCH /api/crm/:id/stage` · `POST /api/crm/:id/close` · `PATCH /api/crm/reorder`.
- `GET /api/crm/sales-by-month?year=&product=`.
- `GET/POST /api/clients/:id/documents` (+ `/download`) · `GET /api/clients/contracts/overview`.
- `POST /api/crm/sync-sheets` — importa leads das planilhas (Meta Ads, Respondi).

---

## 7. Convenções de trabalho

- Alterações de **dados** (correções, cadastros, churn) → script `tsx` direto no Neon.
- Alterações de **código** → editar, `tsc --noEmit` (api + web) e/ou `next build`,
  commit + push (auto-deploy). Confirmar deploy da API pelo `/health` (200).
- Ao mexer em stage/venda/split, preservar os **códigos internos** e as convenções
  acima (98/98, 99/99, split 6%/10%/50-50, TTS 2 meses).
