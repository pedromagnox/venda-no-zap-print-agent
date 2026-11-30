import { app, safeStorage } from 'electron'
import { mkdir, readFile, unlink } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { avisarFalhaDeArmazenamento, descreverErro, gravarComTroca, lerComNovaTentativa, tamanhoDoArquivo } from './arquivoSeguro'

// Wrapper sobre o safeStorage do Electron (DPAPI no Windows).
// Armazena strings criptografadas em arquivos individuais sob userData/secure/.
// Sem dependência nativa (keytar). Em caso de safeStorage indisponível, falha
// pra modo dev (texto plano) com warning explícito.

const SECURE_DIR_NAME = 'secure'

function dir(): string {
  return join(app.getPath('userData'), SECURE_DIR_NAME)
}

function fileFor(key: string): string {
  // Sanitiza key pra evitar path traversal por engano.
  const safe = key.replace(/[^a-zA-Z0-9_-]/g, '_')
  return join(dir(), `${safe}.bin`)
}

export async function setSecure(key: string, value: string): Promise<void> {
  await mkdir(dir(), { recursive: true })
  const file = fileFor(key)
  if (safeStorage.isEncryptionAvailable()) {
    const encrypted = safeStorage.encryptString(value)
    await gravarComTroca(file, encrypted)
  } else {
    // Fallback dev — Linux sem keyring, etc. Não deve acontecer em Win/macOS.
    console.warn(`[safeStorage] encryption unavailable, storing "${key}" as plaintext`)
    await gravarComTroca(file, value)
  }
}

class DecifragemFalhou extends Error {
  readonly causa: unknown
  constructor(causa: unknown) {
    super(descreverErro(causa))
    this.name = 'DecifragemFalhou'
    this.causa = causa
  }
}

export async function getSecure(key: string): Promise<string | null> {
  const file = fileFor(key)
  if (!existsSync(file)) return null
  const nome = `secure/${basename(file)}`
  const lido = await lerComNovaTentativa(nome, async () => {
    const buf = await readFile(file)
    if (buf.length === 0) throw new DecifragemFalhou('o arquivo está vazio')
    if (!safeStorage.isEncryptionAvailable()) return buf.toString('utf8')
    try {
      return safeStorage.decryptString(buf)
    } catch (err) {
      throw new DecifragemFalhou(err)
    }
  })
  if (lido.ok) return lido.valor
  const decifragem = lido.erro instanceof DecifragemFalhou
  avisarFalhaDeArmazenamento(
    `Não deu para ${decifragem ? 'decifrar' : 'ler'} ${nome} (${await tamanhoDoArquivo(file)}): ${descreverErro(decifragem ? (lido.erro as DecifragemFalhou).causa : lido.erro)}.`
  )
  // Buffer corrompido ou chave do OS rotacionada — trata como ausente.
  if (decifragem) return null
  throw lido.erro
}

export async function deleteSecure(key: string): Promise<void> {
  const file = fileFor(key)
  if (existsSync(file)) {
    await unlink(file)
  }
}
