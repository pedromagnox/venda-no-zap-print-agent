import { open, rename, stat, unlink } from 'node:fs/promises'

const ESPERAS_DA_LEITURA_MS = [200, 600, 1500]
const ESPERAS_DA_TROCA_MS = [100, 300, 1000]
const MAXIMO_GUARDADAS = 20

let ouvinte: ((mensagem: string) => void) | null = null
const guardadas: string[] = []

export function avisarFalhaDeArmazenamento(mensagem: string): void {
  if (ouvinte) ouvinte(mensagem)
  else if (guardadas.length < MAXIMO_GUARDADAS) guardadas.push(mensagem)
}

export function ouvirFalhasDeArmazenamento(fn: (mensagem: string) => void): void {
  ouvinte = fn
  for (const mensagem of guardadas.splice(0)) fn(mensagem)
}

const esperar = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

export function descreverErro(err: unknown): string {
  if (err && typeof err === 'object') {
    const { code, name, message } = err as { code?: unknown; name?: unknown; message?: unknown }
    if (typeof code === 'string') return code
    const texto =
      typeof message === 'string'
        ? message
            .replace(/[A-Za-z]:\\[^\s'"]*|\/[^\s'"]*/g, '…')
            .replace(/[\u0000-\u001f]/g, '?')
            .replace(/\.+$/, '')
        : ''
    return [typeof name === 'string' ? name : 'Erro', texto].filter(Boolean).join(': ').slice(0, 160)
  }
  return String(err).slice(0, 160)
}

export async function tamanhoDoArquivo(caminho: string): Promise<string> {
  try {
    return `${(await stat(caminho)).size} bytes`
  } catch (err) {
    return `tamanho desconhecido: ${descreverErro(err)}`
  }
}

export async function lerComNovaTentativa<T>(
  nome: string,
  ler: () => Promise<T>
): Promise<{ ok: true; valor: T } | { ok: false; erro: unknown }> {
  let ultimo: unknown
  for (let tentativa = 0; tentativa <= ESPERAS_DA_LEITURA_MS.length; tentativa++) {
    try {
      const valor = await ler()
      if (tentativa > 0) {
        avisarFalhaDeArmazenamento(
          `A leitura de ${nome} falhou (${descreverErro(ultimo)}) e deu certo na tentativa ${tentativa + 1}.`
        )
      }
      return { ok: true, valor }
    } catch (err) {
      ultimo = err
      const espera = ESPERAS_DA_LEITURA_MS[tentativa]
      if (espera !== undefined) await esperar(espera)
    }
  }
  return { ok: false, erro: ultimo }
}

async function trocar(origem: string, destino: string): Promise<void> {
  for (let tentativa = 0; ; tentativa++) {
    try {
      await rename(origem, destino)
      return
    } catch (err) {
      const code = (err as { code?: unknown }).code
      const espera = ESPERAS_DA_TROCA_MS[tentativa]
      if (espera === undefined || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw err
      await esperar(espera)
    }
  }
}

export async function gravarComTroca(destino: string, dados: string | Uint8Array): Promise<void> {
  const temporario = `${destino}.tmp`
  try {
    const arquivo = await open(temporario, 'w')
    try {
      await arquivo.writeFile(dados)
      await arquivo.sync()
    } finally {
      await arquivo.close()
    }
    await trocar(temporario, destino)
  } catch (err) {
    await unlink(temporario).catch(() => {})
    throw err
  }
}
