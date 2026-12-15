// Cadastro do Playbook GOON 2027 (página estática em /public/playbook-2027): grava o lead no CRM
// pelo cadastro público do GOON OS e leva à página de obrigado, com o PDF e a planilha para baixar.
const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001'
const KIT = '/playbook-2027/arquivos/f414623d598f9010/obrigado.html'

function page(text: string, status: number) {
  return new Response(
    `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Cadastro GOON</title><main style="max-width:34rem;margin:3rem auto;padding:1rem;font:18px system-ui"><h1>Cadastro GOON</h1><p>${text}</p><a href="/playbook-2027#cadastro">Voltar ao formulário</a></main></html>`,
    { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } },
  )
}

// WhatsApp com DDD → +55DDNNNNNNNN (mesmo formato dos leads do grupo); inválido → null.
function phone(raw: string) {
  let s = raw.replace(/\D/g, '')
  if ((s.length === 12 || s.length === 13) && s.startsWith('55')) s = s.slice(2)
  if (!/^[1-9][0-9](?:[2-8][0-9]{7}|9[0-9]{8})$/.test(s) || new Set(s).size < 3) return null
  return '+55' + s
}

export async function GET(req: Request) {
  return Response.redirect(new URL('/playbook-2027#cadastro', req.url), 303)
}

export async function POST(req: Request) {
  let f: FormData
  try {
    f = await req.formData()
  } catch {
    return page('Envie o cadastro pelo formulário do site.', 400)
  }
  const get = (k: string) => String(f.get(k) ?? '').trim().replace(/\s+/g, ' ')
  const name = get('nome'), company = get('marca'), email = get('email').toLowerCase(), tel = phone(get('telefone'))
  const consent = get('contato') === 'sim'
  if (get('site')) return Response.redirect(new URL(KIT, req.url), 303) // robô: não grava
  if (name.length < 2 || name.length > 80 || company.length < 2 || company.length > 100 || email.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !tel) {
    return page('Confira o nome, a empresa, o e-mail e o WhatsApp com DDD.', 400)
  }

  try {
    const r = await fetch(`${API_URL}/api/public/event-lead`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        responsible: name,
        companyName: company,
        email,
        whatsapp: tel,
        leadSource: 'playbook_goon_2027',
        eventName: 'Playbook GOON 2027',
        notes: `Baixou o PDF e a planilha · Aceite de contato comercial pelo WhatsApp: ${consent ? 'sim' : 'não'}`,
      }),
      signal: AbortSignal.timeout(8000),
    })
    if (!r.ok) throw new Error(`event-lead ${r.status}`)
  } catch (e) {
    console.error('[playbook-2027] cadastro não gravado', e)
    return page('Não consegui salvar o cadastro agora. Tente novamente em alguns instantes.', 503)
  }
  return Response.redirect(new URL(KIT, req.url), 303)
}
