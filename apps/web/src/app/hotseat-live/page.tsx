'use client'

import { useState } from 'react'

// Hotseat de live commerce com Pedro Sallun, para os membros da GOON (mesmo modelo da /masterclass).
// As respostas vão para o lead/cliente pelo /api/public/event-lead (observações + histórico).
const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001'
const NEON = '#C7F900'
const sans = 'var(--font-sans)', disp = 'var(--font-display)'
const WHEN = 'Quarta-feira, 23/12, às 20h'
const EVENT_NAME = 'HOTSEAT LIVE COMMERCE · Pedro Sallun · 23/12 20h'

const LIVE_OPTIONS = ['Sim, no Instagram', 'Sim, no TikTok', 'Já fiz e parei', 'Ainda não, quero começar']
const GARGALOS = [
  'Bloqueio ou restrição da live', 'Pouca audiência', 'Treino e performance do host', 'Cenário e fundo da transmissão',
  'Melhores dias e horários', 'Oferta sem destruir a margem', 'Estoque e grade quebrada', 'Equipe e operação da transmissão',
  'Não sei por onde começar', 'Outro',
]
const FATURAMENTO_2027 = [
  'Até R$ 600 mil no ano', 'De R$ 600 mil a R$ 1,2 milhão', 'De R$ 1,2 milhão a R$ 6 milhões',
  'De R$ 6 milhões a R$ 12 milhões', 'Acima de R$ 12 milhões',
]
const PRESENCA = ['Sim, estarei ao vivo', 'Não consigo estar ao vivo']
const CITAR = ['Sim, pode citar minha marca', 'Sim, mas sem citar minha marca', 'Não']

export default function HotseatLivePage() {
  const [f, setF] = useState<Record<string, string>>({})
  const [gargalos, setGargalos] = useState<string[]>([])
  const [sending, setSending] = useState(false)
  const [done, setDone] = useState(false)
  const [error, setError] = useState('')
  const set = (k: string, v: string) => setF(p => ({ ...p, [k]: v }))

  function toggleGargalo(g: string) {
    setGargalos(l => l.includes(g) ? l.filter(x => x !== g) : l.length >= 3 ? l : [...l, g])
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    const missing = [
      !f.responsible?.trim() && 'seu nome', !f.whatsapp?.trim() && 'seu WhatsApp', !f.marca?.trim() && 'sua marca e o @',
      !f.live && 'se já faz live', !gargalos.length && 'seu maior gargalo', !f.fat2027 && 'o faturamento projetado para 2027',
      !f.duvida?.trim() && 'sua principal dúvida', !f.presenca && 'a confirmação de presença', !f.citar && 'se podemos citar sua dúvida',
    ].filter(Boolean)
    if (missing.length) { setError(`Falta preencher: ${missing.join(', ')}.`); return }
    const instagram = f.marca.match(/@[\w.]+/)?.[0]
    const notes = [
      `Hotseat live commerce (membro GOON)`,
      `Faz live: ${f.live}`,
      f.frequencia?.trim() ? `Frequência e resultado: ${f.frequencia.trim()}` : null,
      `Gargalos: ${gargalos.join('; ')}`,
      `Faturamento projetado 2027: ${f.fat2027}`,
      `Dúvida para o Pedro: ${f.duvida.trim()}`,
      f.duvida2?.trim() ? `Segunda dúvida: ${f.duvida2.trim()}` : null,
      `Presença ao vivo: ${f.presenca}`,
      `Citar a dúvida: ${f.citar}`,
    ].filter(Boolean).join('\n')
    setSending(true)
    try {
      const r = await fetch(`${API_URL}/api/public/event-lead`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          responsible: f.responsible, companyName: f.marca.replace(/@[\w.]+/, '').replace(/[\s,;·-]+$/, '').trim() || f.marca,
          whatsapp: f.whatsapp, instagram, notes, eventName: EVENT_NAME, leadSource: 'evento',
        }),
      })
      if (!r.ok) throw new Error()
      setDone(true)
    } catch { setError('Não foi possível enviar. Tente de novo.') } finally { setSending(false) }
  }

  const inp: React.CSSProperties = {
    width: '100%', boxSizing: 'border-box', padding: '13px 14px', borderRadius: 11,
    border: '1px solid #2a2a30', background: '#141418', color: '#fff', fontFamily: sans, fontSize: 15, outline: 'none',
  }
  const lbl: React.CSSProperties = { display: 'block', fontSize: 13, fontWeight: 600, color: 'rgba(255,255,255,0.8)', marginBottom: 6 }
  const help: React.CSSProperties = { fontSize: 12, color: 'rgba(255,255,255,0.45)', margin: '-2px 0 8px', lineHeight: 1.45 }
  const focus = (e: React.FocusEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => { e.currentTarget.style.borderColor = NEON; e.currentTarget.style.boxShadow = '0 0 0 3px rgba(199,249,0,0.15)' }
  const blur = (e: React.FocusEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => { e.currentTarget.style.borderColor = '#2a2a30'; e.currentTarget.style.boxShadow = 'none' }

  // opção escolhida (rádio ou caixa) no visual GOON
  const Choice = ({ label, checked, onClick, square }: { label: string; checked: boolean; onClick: () => void; square?: boolean }) => (
    <button type="button" onClick={onClick} aria-pressed={checked} style={{
      display: 'flex', alignItems: 'center', gap: 10, width: '100%', textAlign: 'left', cursor: 'pointer',
      padding: '11px 13px', borderRadius: 11, fontFamily: sans, fontSize: 14.5, color: '#fff',
      background: checked ? 'rgba(199,249,0,0.10)' : '#141418', border: `1px solid ${checked ? NEON : '#2a2a30'}`,
    }}>
      <span style={{ flex: '0 0 auto', width: 16, height: 16, borderRadius: square ? 4 : '50%', border: `2px solid ${checked ? NEON : '#55555f'}`, background: checked ? NEON : 'transparent' }} />
      {label}
    </button>
  )
  const Radio = ({ name, options }: { name: string; options: string[] }) => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {options.map(o => <Choice key={o} label={o} checked={f[name] === o} onClick={() => set(name, o)} />)}
    </div>
  )

  return (
    <div style={{ minHeight: '100vh', background: '#0A0A0C', color: '#fff', fontFamily: sans }}>
      <style>{`.hs-poster{position:static}@media (min-width:700px){.hs-poster{position:sticky;top:24px}}`}</style>
      <div style={{ maxWidth: 1000, margin: '0 auto', padding: '28px 20px 60px', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 28, alignItems: 'start' }}>
        <div className="hs-poster">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/hotseat-live-v2.jpg" alt="HOTSEAT · quarta-feira 23/12 às 20h · Pedro Sallun, sócio da implayhub · estratégias para alavancar seu live commerce" style={{ width: '100%', height: 'auto', borderRadius: 16, border: '1px solid #1c1c22', display: 'block' }} />
        </div>

        <div>
          {done ? (
            <div style={{ background: '#141418', border: `1px solid ${NEON}`, borderRadius: 16, padding: '32px 26px', textAlign: 'center' }}>
              <div style={{ width: 56, height: 56, borderRadius: '50%', background: NEON, color: '#0A0A0C', display: 'grid', placeItems: 'center', margin: '0 auto 16px', fontSize: 28, fontWeight: 800 }}>✓</div>
              <h2 style={{ fontFamily: disp, fontSize: 22, fontWeight: 700, margin: 0 }}>Respostas enviadas!</h2>
              <p style={{ color: 'rgba(255,255,255,0.65)', fontSize: 14.5, lineHeight: 1.55, marginTop: 10 }}>
                Sua dúvida entra na condução do <b style={{ color: '#fff' }}>Hotseat</b> com Pedro Sallun.<br />
                {WHEN}. Os detalhes de acesso chegam no seu <b style={{ color: NEON }}>WhatsApp</b>.
              </p>
            </div>
          ) : (
            <>
              <div style={{ marginBottom: 20 }}>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 7, padding: '5px 12px', borderRadius: 100, background: 'rgba(199,249,0,0.14)', border: '1px solid rgba(199,249,0,0.3)', marginBottom: 14 }}>
                  <span style={{ width: 6, height: 6, borderRadius: '50%', background: NEON }} />
                  <span style={{ fontSize: 12, fontWeight: 700, letterSpacing: '0.02em' }}>{WHEN} · membros GOON</span>
                </div>
                <h1 style={{ fontFamily: disp, fontSize: 27, fontWeight: 800, letterSpacing: '-0.02em', margin: 0, lineHeight: 1.1 }}>Hotseat com Pedro Sallun: suas dúvidas sobre live commerce</h1>
                <p style={{ color: 'rgba(255,255,255,0.6)', fontSize: 14.5, lineHeight: 1.55, marginTop: 10 }}>
                  Com <b style={{ color: '#fff' }}>Pedro Sallun</b>, sócio da <b style={{ color: '#fff' }}>implayhub</b>. Responda em menos de 3 minutos. As dúvidas mais específicas entram na condução do hotseat.
                </p>
              </div>

              <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
                <div>
                  <label style={lbl}>Seu nome completo *</label>
                  <input value={f.responsible ?? ''} onChange={e => set('responsible', e.target.value)} placeholder="Seu nome" style={inp} onFocus={focus} onBlur={blur} />
                </div>
                <div>
                  <label style={lbl}>Seu WhatsApp com DDD *</label>
                  <input value={f.whatsapp ?? ''} onChange={e => set('whatsapp', e.target.value)} inputMode="tel" placeholder="(00) 00000-0000" style={inp} onFocus={focus} onBlur={blur} />
                </div>
                <div>
                  <label style={lbl}>Sua marca ou empresa e o @ do Instagram *</label>
                  <input value={f.marca ?? ''} onChange={e => set('marca', e.target.value)} placeholder="Minha Marca @minhamarca" style={inp} onFocus={focus} onBlur={blur} />
                </div>
                <div>
                  <label style={lbl}>Hoje você já faz live de venda? *</label>
                  <Radio name="live" options={LIVE_OPTIONS} />
                </div>
                <div>
                  <label style={lbl}>Se já faz, com que frequência e qual é o resultado aproximado por live?</label>
                  <p style={help}>Exemplo: 2 vezes por semana, cerca de R$ 3 mil por live.</p>
                  <input value={f.frequencia ?? ''} onChange={e => set('frequencia', e.target.value)} style={inp} onFocus={focus} onBlur={blur} />
                </div>
                <div>
                  <label style={lbl}>Qual é o seu maior gargalo hoje? *</label>
                  <p style={help}>Escolha até 3 opções.</p>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {GARGALOS.map(g => <Choice key={g} label={g} square checked={gargalos.includes(g)} onClick={() => toggleGargalo(g)} />)}
                  </div>
                </div>
                <div>
                  <label style={lbl}>Quanto você projeta faturar em 2027? *</label>
                  <Radio name="fat2027" options={FATURAMENTO_2027} />
                </div>
                <div>
                  <label style={lbl}>Qual é a sua principal dúvida para o Pedro? *</label>
                  <p style={help}>Seja específico e, se puder, traga um número. Exemplo: faço 2 lives por semana no Instagram, entram 40 pessoas e vendo pouco. O que eu mudo primeiro?</p>
                  <textarea value={f.duvida ?? ''} onChange={e => set('duvida', e.target.value)} rows={3} style={{ ...inp, resize: 'vertical', lineHeight: 1.5 }} onFocus={focus} onBlur={blur} />
                </div>
                <div>
                  <label style={lbl}>Tem uma segunda dúvida?</label>
                  <textarea value={f.duvida2 ?? ''} onChange={e => set('duvida2', e.target.value)} rows={2} style={{ ...inp, resize: 'vertical', lineHeight: 1.5 }} onFocus={focus} onBlur={blur} />
                </div>
                <div>
                  <label style={lbl}>Você confirma presença ao vivo na quarta-feira, 23 de dezembro, às 20h? *</label>
                  <Radio name="presenca" options={PRESENCA} />
                </div>
                <div>
                  <label style={lbl}>Posso citar a sua dúvida durante o hotseat? *</label>
                  <Radio name="citar" options={CITAR} />
                </div>

                {error && <div style={{ background: 'rgba(220,38,38,0.12)', border: '1px solid #dc2626', color: '#fca5a5', borderRadius: 10, padding: '10px 12px', fontSize: 13 }}>{error}</div>}

                <button type="submit" disabled={sending} style={{
                  background: NEON, color: '#0A0A0C', border: 'none', borderRadius: 12, padding: '15px', fontFamily: sans,
                  fontSize: 15.5, fontWeight: 800, cursor: sending ? 'wait' : 'pointer', marginTop: 4,
                  boxShadow: '0 6px 20px rgba(199,249,0,0.35)', opacity: sending ? 0.7 : 1,
                }}>{sending ? 'Enviando…' : 'Enviar minhas respostas'}</button>
                <p style={{ fontSize: 11.5, color: 'rgba(255,255,255,0.4)', textAlign: 'center', margin: 0 }}>
                  Powered by GOON · <span style={{ letterSpacing: '0.06em' }}>GLOBAL <span style={{ color: '#a3cc00' }}>OR</span> NOTHING</span>
                </p>
              </form>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
