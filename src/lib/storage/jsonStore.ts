import { app } from 'electron'
import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { avisarFalhaDeArmazenamento, descreverErro, gravarComTroca, lerComNovaTentativa, tamanhoDoArquivo } from './arquivoSeguro'

// Persistência simples de objetos JSON em userData/config/<key>.json.
// Não criptografa — usado pra dados não-sensíveis (printer config, preferências).
// Dados sensíveis (tokens) usam safeStorage.

const SUBDIR = 'config'

function fileFor(key: string): string {
  const safe = key.replace(/[^a-zA-Z0-9_-]/g, '_')
  return join(app.getPath('userData'), SUBDIR, `${safe}.json`)
}

export async function readJsonFile<T>(key: string, fallback: T): Promise<T> {
  const file = fileFor(key)
  if (!existsSync(file)) return fallback
  const nome = `${SUBDIR}/${basename(file)}`
  const lido = await lerComNovaTentativa(nome, async () => JSON.parse(await readFile(file, 'utf8')) as T)
  if (lido.ok) return lido.valor
  avisarFalhaDeArmazenamento(
    `Não deu para ler ${nome} (${await tamanhoDoArquivo(file)}): ${descreverErro(lido.erro)}. O app seguiu sem ele.`
  )
  // Arquivo corrompido — usa fallback e segue.
  return fallback
}

/**
 * Escreve atomicamente — primeiro grava num .tmp, depois renomeia em cima do
 * arquivo final. Garante que o leitor nunca veja conteúdo parcial mesmo se
 * o processo crashar no meio da gravação. `rename` é atômico em todos os
 * filesystems suportados pelo Windows/Linux/macOS.
 */
export async function writeJsonFile(key: string, value: unknown): Promise<void> {
  const dir = join(app.getPath('userData'), SUBDIR)
  await mkdir(dir, { recursive: true })
  await gravarComTroca(fileFor(key), JSON.stringify(value, null, 2))
}
