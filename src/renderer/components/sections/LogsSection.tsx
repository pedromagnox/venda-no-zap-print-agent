import { useEffect, useRef, useState } from 'react'
import type { LogEntry, ResultadoDoSuporte } from '@shared/types'

type LogsSectionProps = {
  logs: LogEntry[]
  onSendSupport: () => Promise<ResultadoDoSuporte>
  onAbrirChat: (url: string) => void
}

type Envio = { tipo: 'pronto' } | { tipo: 'enviando' } | { tipo: 'enviado'; url: string } | { tipo: 'erro' }

const ENVIADO_POR_MS = 15 * 60_000

export function LogsSection({ logs, onSendSupport, onAbrirChat }: LogsSectionProps): JSX.Element {
  const [envio, setEnvio] = useState<Envio>({ tipo: 'pronto' })
  const caixaRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (envio.tipo !== 'enviado') return
    caixaRef.current?.scrollIntoView({ block: 'nearest' })
    const voltar = (): void => setEnvio({ tipo: 'pronto' })
    const aoEsconder = (): void => {
      if (document.visibilityState === 'hidden') voltar()
    }
    const timer = setTimeout(voltar, ENVIADO_POR_MS)
    document.addEventListener('visibilitychange', aoEsconder)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', aoEsconder)
    }
  }, [envio.tipo])

  const enviar = async (): Promise<void> => {
    setEnvio({ tipo: 'enviando' })
    let r: ResultadoDoSuporte
    try {
      r = await onSendSupport()
    } catch {
      r = { resultado: 'sem-internet' }
    }
    if (r.resultado === 'enviado') setEnvio({ tipo: 'enviado', url: r.url })
    else if (r.resultado === 'sem-internet') setEnvio({ tipo: 'erro' })
    else setEnvio({ tipo: 'pronto' })
  }

  return (
    <section className="section">
      <div className="section-header">
        <span className="section-title">Logs recentes</span>
      </div>
      {logs.length === 0 ? (
        <div className="empty">Sem eventos recentes.</div>
      ) : (
        <div className="log-list">
          {logs.map((l, i) => (
            <div key={i} className="log-line">
              <span style={{ opacity: 0.6 }}>{l.time}</span>{' '}
              <span className={`lvl-${l.level}`}>[{l.level.toUpperCase()}]</span> {l.message}
            </div>
          ))}
        </div>
      )}
      {envio.tipo === 'enviado' ? (
        <div className="suporte-enviado" ref={caixaRef}>
          <p>Seus logs foram enviados ao suporte com sucesso! Vamos te responder no Chat</p>
          <button type="button" className="btn btn-primary btn-block" onClick={() => onAbrirChat(envio.url)}>
            Abrir Chat 🧑‍💻
          </button>
        </div>
      ) : (
        <>
          {envio.tipo === 'erro' && (
            <div className="field-hint suporte-erro">
              Não foi possível enviar os logs agora. Confira a internet e tente de novo.
            </div>
          )}
          <button
            type="button"
            className="btn btn-block"
            style={{ marginTop: 12 }}
            disabled={envio.tipo === 'enviando'}
            onClick={() => void enviar()}
          >
            {envio.tipo === 'enviando' ? 'Enviando…' : envio.tipo === 'erro' ? 'Tentar de novo' : 'Enviar logs ao suporte'}
          </button>
        </>
      )}
    </section>
  )
}
