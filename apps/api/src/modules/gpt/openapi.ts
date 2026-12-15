// Especificação para o GPT personalizado (ChatGPT > Actions). Servida em /api/gpt/openapi.json.
const mes = { name: 'mes', in: 'query', required: false, description: 'Mês no formato AAAA-MM (padrão: mês atual).', schema: { type: 'string' } }
const ok = { '200': { description: 'OK', content: { 'application/json': { schema: { type: 'object' } } } } }
const okList = { '200': { description: 'OK', content: { 'application/json': { schema: { type: 'array', items: { type: 'object' } } } } } }

export const GPT_OPENAPI = {
  openapi: '3.1.0',
  info: { title: 'GOON OS', version: '1.0.0', description: 'Leitura dos dados do GOON OS (vendas, caixa, entradas, saídas, clientes, CRM e onboarding). Valores em reais.' },
  servers: [{ url: 'https://goon-os-api.vercel.app' }],
  components: {
    schemas: {},
    securitySchemes: { ApiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' } },
  },
  security: [{ ApiKey: [] }],
  paths: {
    '/api/gpt/resumo': {
      get: { operationId: 'resumoDoMes', summary: 'Resumo financeiro do mês: vendas, recebido, a receber, saídas e atrasados.', parameters: [mes], responses: ok },
    },
    '/api/gpt/vendas': {
      get: {
        operationId: 'vendasPorMes', summary: 'Vendas por mês no ano (cada ciclo de plano é uma venda), com total por programa.',
        parameters: [
          { name: 'ano', in: 'query', required: false, description: 'Ano, ex.: 2026.', schema: { type: 'string' } },
          { name: 'produto', in: 'query', required: false, description: 'Código do programa: GE, GI, TTS, TTSG, GA, GS, AURA.', schema: { type: 'string' } },
        ],
        responses: ok,
      },
    },
    '/api/gpt/fluxo': {
      get: {
        operationId: 'fluxoDeCaixa', summary: 'Fluxo de caixa por mês (entradas e saídas realizadas e previstas) e entradas vencidas sem baixa.',
        parameters: [
          { name: 'de', in: 'query', required: false, description: 'Data inicial AAAA-MM-DD (padrão: dia 1 do mês atual).', schema: { type: 'string' } },
          { name: 'ate', in: 'query', required: false, description: 'Data final AAAA-MM-DD (padrão: fim do mês atual). Para projeção, use meses à frente.', schema: { type: 'string' } },
        ],
        responses: ok,
      },
    },
    '/api/gpt/entradas': {
      get: {
        operationId: 'listarEntradas', summary: 'Parcelas de clientes (entradas): pagas, em aberto ou vencidas.',
        parameters: [
          mes,
          { name: 'status', in: 'query', required: false, description: 'pagas, abertas ou vencidas (vencidas ignora o mês).', schema: { type: 'string', enum: ['pagas', 'abertas', 'vencidas'] } },
          { name: 'cliente', in: 'query', required: false, description: 'Parte do nome do cliente.', schema: { type: 'string' } },
        ],
        responses: okList,
      },
    },
    '/api/gpt/saidas': {
      get: {
        operationId: 'listarSaidas', summary: 'Saídas (despesas, impostos, repasses): pagas, sem baixa ou vencidas.',
        parameters: [
          mes,
          { name: 'status', in: 'query', required: false, description: 'pagas, abertas ou vencidas (vencidas ignora o mês).', schema: { type: 'string', enum: ['pagas', 'abertas', 'vencidas'] } },
          { name: 'categoria', in: 'query', required: false, description: 'IMPOSTOS, MENTORIA (repasses), COMISSAO, PESSOAL, ESTRUTURA, SISTEMAS, MARKETING, DEVOLUCAO, OUTRO.', schema: { type: 'string' } },
        ],
        responses: okList,
      },
    },
    '/api/gpt/clientes': {
      get: { operationId: 'listarClientes', summary: 'Clientes com planos, situação (ativo, recorrente, base), standby e valores em aberto.', responses: okList },
    },
    '/api/gpt/crm': {
      get: {
        operationId: 'crmResumo', summary: 'Métricas do funil do CRM e lista de leads (sem contatos).',
        parameters: [{ name: 'etapa', in: 'query', required: false, description: 'Filtra leads por etapa: GRUPO, NOVO, CONTATAR, FUP, REUNIAO_AGENDADA, EM_NEGOCIACAO, REPESCAGEM, PERDIDO, FECHADO.', schema: { type: 'string' } }],
        responses: ok,
      },
    },
    '/api/gpt/onboarding': {
      get: { operationId: 'onboardingResumo', summary: 'Onboarding dos clientes: itens feitos e pendentes, D0, D1 e assinatura do contrato.', responses: okList },
    },
  },
}
