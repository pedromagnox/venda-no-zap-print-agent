import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, chmodSync, existsSync, mkdirSync } from 'node:fs'
import { writeFile as escreverDireto, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const pasta = mkdtempSync(join(process.env.TESTE_PASTA ?? tmpdir(), 'armazenamento-'))
process.env.TESTE_USERDATA = pasta

const eletron = `
const CABECALHO = 'CIFRA1'
export const app = { getPath: () => process.env.TESTE_USERDATA }
export const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (s) => Buffer.concat([Buffer.from(CABECALHO), Buffer.from(s, 'utf8')]),
  decryptString: (b) => {
    if (b.length < CABECALHO.length || b.subarray(0, CABECALHO.length).toString() !== CABECALHO)
      throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.')
    return b.subarray(CABECALHO.length).toString('utf8')
  }
}
`
register(
  'data:text/javascript,' +
    encodeURIComponent(`
export async function resolve(especificador, contexto, proximo) {
  if (especificador === 'electron') return { url: 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(eletron)}), shortCircuit: true }
  if ((especificador.startsWith('./') || especificador.startsWith('../')) && !/\\.[cm]?[jt]s$/.test(especificador)) {
    try { return await proximo(especificador + '.ts', contexto) } catch {}
  }
  return proximo(especificador, contexto)
}`)
)

const { setSecure, getSecure } = await import('../src/lib/storage/safeStorage.ts')
const { readJsonFile, writeJsonFile } = await import('../src/lib/storage/jsonStore.ts')
const { ouvirFalhasDeArmazenamento } = await import('../src/lib/storage/arquivoSeguro.ts')

const secure = (nome) => join(pasta, 'secure', `${nome}.bin`)
const config = (nome) => join(pasta, 'config', `${nome}.json`)
mkdirSync(join(pasta, 'config'), { recursive: true })
writeFileSync(config('antes'), '{"quebrado"')
const lidoAntes = await readJsonFile('antes', { padrao: true })

const avisos = []
ouvirFalhasDeArmazenamento((m) => avisos.push(m))
const avisosDesde = (n) => avisos.slice(n)

test.after(() => rmSync(pasta, { recursive: true, force: true }))

test('falha de leitura antes do log existir fica guardada e chega quando ele começa a ouvir', () => {
  assert.deepEqual(lidoAntes, { padrao: true })
  assert.equal(avisos.length, 1)
  assert.match(avisos[0], /^Não deu para ler config\/antes\.json \(11 bytes\): SyntaxError: .+\. O app seguiu sem ele\.$/)
})

test('setSecure e getSecure guardam e devolvem o valor, sem sobrar o .tmp', async () => {
  await setSecure('accounts', '[{"storeId":"a","refreshToken":"r1"}]')
  assert.equal(await getSecure('accounts'), '[{"storeId":"a","refreshToken":"r1"}]')
  assert.deepEqual(readdirSync(join(pasta, 'secure')), ['accounts.bin'])
})

async function lerNoMeioDaGravacao(gravar, nome) {
  const grande = (letra) => JSON.stringify([{ storeId: letra, refreshToken: letra.repeat(400_000) }])
  await gravar(grande('a'))
  let parar = false
  let pelaMetade = 0
  let leituras = 0
  const leitor = (async () => {
    while (!parar) {
      const buf = await readFile(secure(nome)).catch(() => null)
      leituras++
      if (!buf || buf.length < 6 || buf.subarray(0, 6).toString() !== 'CIFRA1') pelaMetade++
      else {
        try {
          JSON.parse(buf.subarray(6).toString('utf8'))
        } catch {
          pelaMetade++
        }
      }
      await new Promise((r) => setImmediate(r))
    }
  })()
  for (let i = 0; i < 150; i++) await gravar(grande(i % 2 ? 'a' : 'b'))
  parar = true
  await leitor
  return { pelaMetade, leituras }
}

test('controle: gravando direto em cima, quem lê no meio pega o arquivo pela metade', async () => {
  mkdirSync(join(pasta, 'secure'), { recursive: true })
  const direto = (valor) => escreverDireto(secure('controle'), Buffer.concat([Buffer.from('CIFRA1'), Buffer.from(valor)]))
  const { pelaMetade, leituras } = await lerNoMeioDaGravacao(direto, 'controle')
  assert.ok(pelaMetade > 0, `nenhuma leitura pela metade em ${leituras}`)
})

test('setSecure grava com troca: quem lê no meio nunca vê o arquivo pela metade', async () => {
  const { pelaMetade, leituras } = await lerNoMeioDaGravacao((valor) => setSecure('troca', valor), 'troca')
  assert.equal(pelaMetade, 0, `${pelaMetade} de ${leituras} leituras pela metade`)
  assert.ok(!existsSync(`${secure('troca')}.tmp`))
})

test('getSecure tenta de novo quando a leitura falha por um instante, e registra', async () => {
  await setSecure('instante', 'valor-certo')
  const n = avisos.length
  chmodSync(secure('instante'), 0o000)
  setTimeout(() => chmodSync(secure('instante'), 0o600), 350)
  assert.equal(await getSecure('instante'), 'valor-certo')
  assert.deepEqual(avisosDesde(n), ['A leitura de secure/instante.bin falhou (EACCES) e deu certo na tentativa 3.'])
})

test('código de conexão vazio (gravação cortada): volta como ausente, com o tamanho no log', async () => {
  writeFileSync(secure('vazio'), '')
  const n = avisos.length
  assert.equal(await getSecure('vazio'), null)
  assert.deepEqual(avisosDesde(n), ['Não deu para decifrar secure/vazio.bin (0 bytes): o arquivo está vazio.'])
})

test('código de conexão estragado: volta como ausente, com o erro da decifragem no log', async () => {
  writeFileSync(secure('lixo'), 'lixo')
  const n = avisos.length
  assert.equal(await getSecure('lixo'), null)
  assert.deepEqual(avisosDesde(n), [
    'Não deu para decifrar secure/lixo.bin (4 bytes): Error: Error while decrypting the ciphertext provided to safeStorage.decryptString.'
  ])
})

test('erro de leitura que não passa continua subindo, como antes, e fica no log', async () => {
  await setSecure('travado', 'x')
  chmodSync(secure('travado'), 0o000)
  const n = avisos.length
  await assert.rejects(getSecure('travado'), { code: 'EACCES' })
  chmodSync(secure('travado'), 0o600)
  assert.deepEqual(avisosDesde(n), ['Não deu para ler secure/travado.bin (7 bytes): EACCES.'])
})

test('getSecure de arquivo que não existe volta null sem log', async () => {
  const n = avisos.length
  assert.equal(await getSecure('nunca-gravado'), null)
  assert.deepEqual(avisosDesde(n), [])
})

test('impressora: leitura que falha por um instante não esquece a impressora', async () => {
  const impressora = { type: 'windows_spooler', spoolerName: 'Termica', paperWidth: 80 }
  await writeJsonFile('printer', impressora)
  assert.ok(!existsSync(`${config('printer')}.tmp`))
  const n = avisos.length
  chmodSync(config('printer'), 0o000)
  setTimeout(() => chmodSync(config('printer'), 0o600), 100)
  assert.deepEqual(await readJsonFile('printer', { type: 'network', paperWidth: 80 }), impressora)
  assert.deepEqual(avisosDesde(n), ['A leitura de config/printer.json falhou (EACCES) e deu certo na tentativa 2.'])
})

test('impressora: arquivo estragado segue com o padrão, como antes, e fica no log com o tamanho', async () => {
  writeFileSync(config('estragado'), Buffer.alloc(40))
  const n = avisos.length
  assert.deepEqual(await readJsonFile('estragado', { padrao: 1 }), { padrao: 1 })
  assert.equal(avisosDesde(n).length, 1)
  assert.match(avisosDesde(n)[0], /^Não deu para ler config\/estragado\.json \(40 bytes\): SyntaxError: .+\. O app seguiu sem ele\.$/)
})

test('impressora que nunca foi escolhida: padrão sem log', async () => {
  const n = avisos.length
  assert.deepEqual(await readJsonFile('nunca', { padrao: 2 }), { padrao: 2 })
  assert.deepEqual(avisosDesde(n), [])
})

test('writeJsonFile troca o arquivo inteiro', async () => {
  await writeJsonFile('preferences', { autoStart: true })
  assert.deepEqual(JSON.parse(readFileSync(config('preferences'), 'utf8')), { autoStart: true })
  assert.ok(!readdirSync(join(pasta, 'config')).some((f) => f.endsWith('.tmp')))
})
