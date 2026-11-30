import { ipcMain, clipboard, shell, type BrowserWindow } from 'electron'
import { ApiError } from '@lib/api/client'
import type { AgentState } from './agentState'
import type { DeviceFingerprint } from '@lib/auth/device'
import {
  makePrinter,
  buildTestPage,
  buildTestPageText,
  detectPrintMode,
  PrinterError,
  listSpoolerPrinters
} from '@lib/printer'
import type { DiscoveredSpoolerPrinter } from '@lib/printer'
import * as semFila from '@lib/printer/semFila'
import { sanitize } from '@lib/telemetry/sanitize'
import { imprimirPeloDriver } from './imprimirPeloDriver'
import { writeJsonFile } from '@lib/storage/jsonStore'
import { formatLogTime } from '@shared/logTime'
import { applyAutoStart } from './autoStart'
import { abrirConfiguracaoDoWindows, aplicarInicioAutomatico } from './windowsStore'
import type { StoreConnection } from './storeConnection'
import { randomUUID } from 'node:crypto'
import {
  CHAVE_PRINCIPAL,
  MAXIMO_DE_IMPRESSORAS,
  alvoDaImpressora,
  comCores,
  configDaImpressora,
  nomeDeFabrica,
  type AgentSnapshot,
  type ImpressoraExtra,
  type ImpressoraSemFila,
  type InstalarImpressoraResult,
  type PrinterConfig,
  type Preferences,
  type PrinterType,
  type PrintModeSelection,
  type PaginaDoWindows,
  type ResultadoDoSuporte,
  chatDaLoja,
  linkDoChat,
  podeAbrirNoNavegador
} from '@shared/types'

export type IpcDeps = {
  state: AgentState
  device: DeviceFingerprint
  appVersion: string
  /** v1.11.0: conexões vivas, uma por loja. */
  connections: Map<string, StoreConnection>
  connectStore: (refreshToken: string) => Promise<{ storeId: string; storeName: string }>
  disconnectStore: (storeId: string) => Promise<void>
  /** A impressora é uma só: teste também passa pelo mutex das lojas. */
  withPrinter: <T>(fn: () => Promise<T>) => Promise<T>
  /** v1.14.0: manda à loja as impressoras deste computador e guarda os nomes. */
  sincronizarImpressoras: () => Promise<void>
}

export type ConnectResult =
  | { ok: true; storeName: string }
  | { ok: false; error: string }

export type TestPrintResult =
  | { ok: true }
  | { ok: false; error: string; code?: string; hint?: string }

/** Mensagem orientativa pra ajudar o lojista a resolver sozinho. */
function buildErrorHint(printerType: PrinterType, code: string): string {
  if (printerType === 'windows_spooler') {
    if (code === 'DRIVER_MISSING' || code === 'IO_ERROR' || code === 'TIMEOUT' || code === 'OFFLINE') {
      return (
        'Confira se a impressora está ligada. Em Configurações > Impressoras e scanners > a impressora > ' +
        'Propriedades da impressora > Portas, a porta tem que ser a dela: USB00x no cabo USB, COMx no Bluetooth ' +
        '(nunca LPT1). Se pareou o Bluetooth de novo, use «Usar esta» outra vez.'
      )
    }
    if (code === 'ACCESS_DENIED') {
      return 'O Windows recusou acesso ao spooler. Reinicie o serviço de Spooler ou rode o app como Administrador.'
    }
  }
  if (printerType === 'network') {
    if (code === 'CONN_REFUSED' || code === 'TIMEOUT' || code === 'OFFLINE') {
      return 'Confirme o IP da impressora e se ela está na mesma rede. Tente: ping <ip-da-impressora>.'
    }
  }
  return ''
}

function nowLogTime(): string {
  return formatLogTime()
}

// Log estruturado da detecção de driver (v1.5.1). Antes a detecção era um
// black box — se o Get-Printer falhava em silêncio, badge não aparecia e
// ninguém sabia o porquê. Agora cada tentativa loga reason + driver.
function logDetectionResult(
  state: AgentState,
  d: { mode: 'escpos' | 'compatibility'; driver: string | null; reason: string; error?: string },
  trigger: string
): void {
  if (d.reason === 'detected') {
    const driverStr = d.driver ?? '(sem nome)'
    const modeStr = d.mode === 'compatibility' ? 'compatibilidade' : 'normal (ESC/POS)'
    state.pushLog({
      time: nowLogTime(),
      level: d.mode === 'compatibility' ? 'warn' : 'info',
      message: `Driver detectado [${trigger}]: "${driverStr}" → modo ${modeStr}.`
    })
    return
  }
  // 'not-spooler' (impressora de rede) e 'no-spooler-name' (nada selecionado
  // ainda) são estados esperados, não indeterminação — o boot (index.ts) já
  // os suprime. v1.10.7: suprime aqui também; como o wizard chama setPrinter
  // a cada tecla digitada, isso gerava ~1 WARN/tecla e afogava o log de
  // suporte (caso 07/08/2026: 20+ linhas em 20s).
  if (d.reason === 'not-spooler' || d.reason === 'no-spooler-name') return
  // Casos non-happy: loga com warn pra ficar visível no suporte.
  state.pushLog({
    time: nowLogTime(),
    level: 'warn',
    message: `Detecção de driver [${trigger}] indeterminada: ${d.reason}${d.error ? ` — ${d.error}` : ''}. Default: ESC/POS.`
  })
}

function printerContext(config: PrinterConfig): {
  printerType: PrinterType
  printerHost?: string
} {
  if (config.type === 'network' && config.host) {
    return { printerType: 'network', printerHost: config.host }
  }
  // v0.4.0: pro spooler do Windows, mandar o nome da impressora (ex: "G250")
  // como printerHost — útil pra diagnóstico quando o lojista tiver 2 impressoras
  // ou trocar a atual sem avisar.
  if (config.type === 'windows_spooler' && config.spoolerName) {
    return { printerType: 'windows_spooler', printerHost: config.spoolerName }
  }
  return { printerType: config.type }
}

export function registerIpc(deps: IpcDeps, getWindow: () => BrowserWindow | null): void {
  const { state, device, appVersion, connections, connectStore, disconnectStore, withPrinter, sincronizarImpressoras } =
    deps
  let sincronizarTimer: NodeJS.Timeout | null = null
  const sincronizarDaquiAPouco = (): void => {
    if (sincronizarTimer) clearTimeout(sincronizarTimer)
    sincronizarTimer = setTimeout(() => {
      sincronizarTimer = null
      void sincronizarImpressoras()
    }, 3_000)
  }
  const salvarExtras = (extras: ImpressoraExtra[]): Promise<void> => {
    const comCor = comCores(extras)
    state.setExtras(comCor)
    return writeJsonFile('impressoras-extras', comCor)
  }
  // Teste de impressão e cupom-amostra são da MÁQUINA, não de uma loja — mas
  // o cupom-amostra vem do servidor, então usamos a primeira loja conectada.
  const anyConnection = (): StoreConnection | null => connections.values().next().value ?? null
  let kickTimer: NodeJS.Timeout | null = null

  ipcMain.handle('agent:getSnapshot', (): AgentSnapshot => state.get())

  state.on('change', (snap: AgentSnapshot) => {
    const win = getWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send('agent:snapshot', snap)
    }
  })

  ipcMain.handle('app:version', () => appVersion)

  ipcMain.handle('app:readClipboard', (): string => {
    try {
      return clipboard.readText() ?? ''
    } catch {
      return ''
    }
  })

  ipcMain.handle('agent:connect', async (_e, refreshToken: string): Promise<ConnectResult> => {
    if (typeof refreshToken !== 'string' || refreshToken.trim().length < 4) {
      return { ok: false, error: 'Token inválido — cole o token gerado no painel da loja.' }
    }
    try {
      // v1.11.0: ADICIONA uma loja em vez de substituir a anterior. Colar o
      // token de uma loja já conectada apenas renova aquela entrada.
      const { storeName } = await connectStore(refreshToken.trim())
      state.pushLog({
        time: nowLogTime(),
        level: 'info',
        message: `Conectado à loja: ${storeName}`
      })
      return { ok: true, storeName }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      state.pushLog({
        time: nowLogTime(),
        level: 'error',
        message: `Falha ao conectar: ${msg}`
      })
      return { ok: false, error: msg }
    }
  })

  /** Desconecta UMA loja — o botão de cada linha da lista. */
  ipcMain.handle('agent:disconnectStore', async (_e, storeId: string): Promise<void> => {
    const name = state.get().stores.find((s) => s.storeId === storeId)?.storeName ?? 'loja'
    await disconnectStore(storeId)
    state.pushLog({ time: nowLogTime(), level: 'info', message: `Loja desconectada: ${name}` })
    if (state.get().stores.length === 0) {
      state.setStatus('yellow', 'Desconectado. Cole um token pra conectar uma loja.')
    }
  })

  ipcMain.handle('agent:disconnect', async () => {
    for (const storeId of [...connections.keys()]) await disconnectStore(storeId)
    state.setConnection(false, null, null)
    state.setStatus('yellow', 'Desconectado. Cole um novo token pra reconectar.')
  })

  ipcMain.handle(
    'agent:setPrinter',
    async (_e, printer: PrinterConfig, chave?: string): Promise<{ ok: boolean; error?: string }> => {
      const repetida = impressoraNoMesmoAlvo(state.get(), printer, chave ?? CHAVE_PRINCIPAL)
      if (repetida) {
        return { ok: false, error: `Essa impressora já está em «${repetida}». Escolha outra.` }
      }
      if (printer.paperWidth !== configDaImpressora(state.get(), chave).paperWidth) {
        printer = { ...printer, larguraEscolhida: true }
      }
      if (chave && chave !== CHAVE_PRINCIPAL) {
        const extras = state.get().extras
        if (!extras.some((e) => e.chave === chave)) return { ok: false, error: 'Essa impressora não existe mais neste computador.' }
        try {
          await salvarExtras(extras.map((e) => (e.chave === chave ? { ...e, config: printer } : e)))
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
        if (kickTimer) clearTimeout(kickTimer)
        kickTimer = setTimeout(() => {
          kickTimer = null
          for (const conn of connections.values()) conn.kick()
        }, 3_000)
        sincronizarDaquiAPouco()
        return { ok: true }
      }
      sincronizarDaquiAPouco()
      state.setPrinter(printer)
      // Re-detecta o driver da nova impressora pra ativar/desativar modo
      // compatibilidade. Async — UI já vai ter renderizado o printer novo, a
      // flag printMode atualiza alguns segundos depois quando PS responde.
      void detectPrintMode(printer).then((d) => {
        state.setPrintMode(d.mode, d.driver)
        logDetectionResult(state, d, 'setPrinter')
      })
      // Com o WebSocket conectado o loop só age quando acordado: sem este kick,
      // os pedidos que esperavam a impressora só sairiam no próximo pedido novo.
      // Com ESPERA de 3 s: o wizard chama setPrinter a cada tecla do IP da
      // impressora de rede, e um kick por tecla tentaria imprimir em "192.1" e
      // gastaria as tentativas do pedido.
      if (kickTimer) clearTimeout(kickTimer)
      kickTimer = setTimeout(() => {
        kickTimer = null
        for (const conn of connections.values()) conn.kick()
      }, 3_000)
      try {
        await writeJsonFile('printer', printer)
        return { ok: true }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        state.pushLog({
          time: nowLogTime(),
          level: 'error',
          message: `Falha ao salvar configuração da impressora: ${msg}`
        })
        return { ok: false, error: msg }
      }
    }
  )

  ipcMain.handle('agent:abrirConfiguracaoDoWindows', (_e, pagina: PaginaDoWindows) => {
    abrirConfiguracaoDoWindows(pagina === 'aplicativos' ? 'aplicativos' : 'inicializacao')
  })

  ipcMain.handle(
    'agent:setPreferences',
    async (_e, prefs: Preferences): Promise<{ ok: boolean; error?: string }> => {
      state.setPreferences(prefs)
      try {
        await writeJsonFile('preferences', prefs)
        if (process.windowsStore) void aplicarInicioAutomatico(prefs.autoStart)
        else applyAutoStart(prefs.autoStart)
        return { ok: true }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        state.pushLog({
          time: nowLogTime(),
          level: 'error',
          message: `Falha ao salvar preferências: ${msg}`
        })
        return { ok: false, error: msg }
      }
    }
  )

  ipcMain.handle('agent:testPrint', async (_e, chave?: string): Promise<TestPrintResult> => {
    const config = configDaImpressora(state.get(), chave)
    const startedAt = Date.now()
    anyConnection()?.telemetry.emit({ type: 'print_attempt', ...printerContext(config) })
    // Re-detecta o modo na hora do teste — garante que a flag refletida no
    // state está fresca e que o teste usa o caminho certo (TEXT vs RAW).
    const detected = await detectPrintMode(config)
    state.setPrintMode(detected.mode, detected.driver)
    logDetectionResult(state, detected, 'testPrint')
    try {
      const printer = makePrinter(config)
      await withPrinter(async () => {
        if (config.printMode === 'driver') {
          const conn = anyConnection()
          if (!conn || config.type !== 'windows_spooler' || !config.spoolerName) {
            throw new PrinterError('INVALID_CONFIG', 'o modo pelo driver do Windows precisa da loja conectada e de uma impressora instalada no Windows')
          }
          const test = await conn.endpoints.testReceipt('driver', config.paperWidth, chave ?? CHAVE_PRINCIPAL)
          await imprimirPeloDriver(Buffer.from(test.bytesB64, 'base64'), config.spoolerName)
          return
        }
        try {
          const testData: Buffer | string = detected.mode === 'compatibility'
            ? buildTestPageText()
            : buildTestPage()
          await printer.print(testData, 'Teste - Venda no Zap')
        } finally {
          await printer.close()
        }
      })
      const durationMs = Date.now() - startedAt
      state.pushHistory({
        id: `test_${randomUUID().slice(0, 8)}`,
        orderNumber: 'TESTE',
        printedAt: new Date().toISOString(),
        status: 'success'
      })
      state.pushLog({
        time: nowLogTime(),
        level: 'info',
        message: `Teste impresso em ${printer.describe()} (${durationMs}ms)`
      })
      state.setStatus('green', 'Teste impresso com sucesso.')
      anyConnection()?.telemetry.emit({ type: 'print_success', durationMs, ...printerContext(config) })
      return { ok: true }
    } catch (err) {
      const code = err instanceof PrinterError ? err.code : 'IO_ERROR'
      const msg = err instanceof Error ? err.message : String(err)
      const durationMs = Date.now() - startedAt
      state.pushHistory({
        id: `test_${randomUUID().slice(0, 8)}`,
        orderNumber: 'TESTE',
        printedAt: new Date().toISOString(),
        status: 'failure'
      })
      const hint = buildErrorHint(config.type, code)
      state.pushLog({
        time: nowLogTime(),
        level: 'error',
        message: `Teste falhou (${code}): ${msg}${hint ? '. ' + hint : ''}`
      })
      state.setStatus('red', `Erro na impressora: ${code}`)
      anyConnection()?.telemetry.emit({
        type: 'print_failure',
        durationMs,
        errorCode: code,
        errorMessage: msg,
        ...printerContext(config)
      })
      return { ok: false, error: msg, code, hint }
    }
  })

  // Wizard de modo de impressão: imprime o cupom-amostra do servidor no `mode`
  // pedido (escpos/ascii/raster), SEMPRE RAW. Diferente do testPrint() (página
  // local) — aqui o raster só o servidor desenha, e exercita o caminho real.
  ipcMain.handle(
    'agent:printTestReceipt',
    async (_e, mode: PrintModeSelection, chave?: string): Promise<TestPrintResult> => {
      const config = configDaImpressora(state.get(), chave)
      const startedAt = Date.now()
      try {
        const conn = anyConnection()
        if (!conn) throw new Error('Nenhuma loja conectada — conecte uma loja antes de testar.')
        const test = await conn.endpoints.testReceipt(mode, config.paperWidth, chave ?? CHAVE_PRINCIPAL)
        const bytes = Buffer.from(test.bytesB64, 'base64')
        if (mode === 'driver') {
          if (config.type !== 'windows_spooler' || !config.spoolerName) {
            throw new PrinterError('INVALID_CONFIG', 'o modo pelo driver do Windows precisa de uma impressora instalada no Windows')
          }
          const fila = config.spoolerName
          await withPrinter(() => imprimirPeloDriver(bytes, fila))
        } else {
          const printer = makePrinter(config)
          await withPrinter(async () => {
            try {
              await printer.print(bytes, 'Teste de modo - Venda no Zap')
            } finally {
              await printer.close()
            }
          })
        }
        state.pushLog({
          time: nowLogTime(),
          level: 'info',
          message: `Teste de modo [${mode}] impresso em ${config.type === 'windows_spooler' ? `spooler://${config.spoolerName ?? ''}` : `${config.host ?? ''}:${config.port ?? ''}`} (${Date.now() - startedAt}ms)`
        })
        return { ok: true }
      } catch (err) {
        const code = err instanceof PrinterError ? err.code : 'IO_ERROR'
        const msg = err instanceof Error ? err.message : String(err)
        const hint = buildErrorHint(config.type, code)
        state.pushLog({
          time: nowLogTime(),
          level: 'warn',
          message: `Teste de modo [${mode}] falhou (${code}): ${msg}`
        })
        return { ok: false, error: msg, code, hint }
      }
    }
  )

  ipcMain.handle('agent:enviarSuporte', async (_e, texto: string): Promise<ResultadoDoSuporte> => {
    const conn = connections.values().next().value as StoreConnection | undefined
    if (!conn || typeof texto !== 'string' || !texto.trim()) return { resultado: 'sem-rota' }
    try {
      const r = await conn.endpoints.enviarSuporte(texto.slice(0, 4096))
      if (r?.ok !== true) return { resultado: 'sem-rota' }
      state.pushLog({ time: nowLogTime(), level: 'info', message: 'Logs enviados ao suporte pelo Chat.' })
      return { resultado: 'enviado', url: linkDoChat(r.url) }
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        state.pushLog({
          time: nowLogTime(),
          level: 'info',
          message: 'O Chat do suporte já recebeu relatórios deste computador há pouco (429): não mandei de novo.'
        })
        return { resultado: 'enviado', url: chatDaLoja(conn.storeId) }
      }
      const vaiPeloWhatsApp =
        (err instanceof Error && err.message === 'NOT_CONNECTED') ||
        (err instanceof ApiError &&
          ((err.status >= 400 && err.status < 500) || (err.status === 503 && err.bodyText.includes('ATENDENTE_INDISPONIVEL'))))
      if (vaiPeloWhatsApp) {
        state.pushLog({
          time: nowLogTime(),
          level: 'warn',
          message: `O Chat do suporte não recebeu os logs${err instanceof ApiError ? ` (${err.status})` : ''}: eles vão pelo WhatsApp.`
        })
        return { resultado: 'sem-rota' }
      }
      if (err instanceof ApiError) {
        state.pushLog({ time: nowLogTime(), level: 'warn', message: `O Chat do suporte não respondeu (${err.status}): é só tentar de novo.` })
      }
      return { resultado: 'sem-internet' }
    }
  })

  ipcMain.handle('agent:abrirNoNavegador', async (_e, url: string): Promise<boolean> => {
    if (!podeAbrirNoNavegador(url)) return false
    await shell.openExternal(url)
    return true
  })

  // v1.12.0: térmica Bluetooth pareada ou USB sem driver, ainda sem fila.
  // A tela pergunta a cada 5 s; o log só ganha linha quando o resumo muda.
  let diagnosticoLogado = ''
  ipcMain.handle('agent:listSemFila', async (): Promise<ImpressoraSemFila[]> => {
    try {
      const itens = await semFila.listarSemFila()
      const diagnostico = semFila.diagnosticoDaBusca()
      if (diagnostico && diagnostico !== diagnosticoLogado) {
        diagnosticoLogado = diagnostico
        state.pushLog({ time: nowLogTime(), level: 'info', message: `Busca de impressoras: ${diagnosticoLogado}` })
      }
      return itens
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      state.pushLog({ time: nowLogTime(), level: 'warn', message: `Busca de impressora sem fila falhou: ${msg}` })
      return []
    }
  })

  ipcMain.handle(
    'agent:instalarImpressora',
    async (_e, item: ImpressoraSemFila): Promise<InstalarImpressoraResult> => {
      state.pushLog({
        time: nowLogTime(),
        level: 'info',
        message: `Criando a impressora "${item.suggestedQueueName}" na ${item.port} (${item.kind === 'bluetooth' ? 'Bluetooth' : 'USB'}: ${item.label})…`
      })
      const result = await semFila.criarFilaGenerica(item.port, item.suggestedQueueName)
      anyConnection()?.telemetry.emit(
        result.ok
          ? { type: 'printer_created', port: item.port, kind: item.kind, elevated: result.elevated }
          : { type: 'printer_create_failed', port: item.port, kind: item.kind, errorMessage: sanitize(result.error).slice(0, 300) }
      )
      state.pushLog(
        result.ok
          ? {
              time: nowLogTime(),
              level: 'info',
              message: `Impressora "${result.queueName}" criada na ${item.port}${result.elevated ? ' (com permissão do Windows)' : ''}.`
            }
          : {
              time: nowLogTime(),
              level: 'warn',
              message: `Não deu para criar a impressora na ${item.port}: ${result.error}`
            }
      )
      return result
    }
  )

  ipcMain.handle('agent:adicionarImpressora', async (): Promise<{ ok: boolean; chave?: string; error?: string }> => {
    const snap = state.get()
    if (snap.extras.length >= MAXIMO_DE_IMPRESSORAS - 1) {
      return { ok: false, error: `O máximo é de ${MAXIMO_DE_IMPRESSORAS} impressoras neste computador.` }
    }
    const chave = `imp-${randomUUID().slice(0, 8)}`
    try {
      await salvarExtras([
        ...snap.extras,
        { chave, config: { type: 'windows_spooler', spoolerName: '', paperWidth: snap.printer.paperWidth } }
      ])
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
    state.pushLog({ time: nowLogTime(), level: 'info', message: 'Impressora nova adicionada: escolha qual é e faça o teste.' })
    return { ok: true, chave }
  })

  ipcMain.handle('agent:removerImpressora', async (_e, chave: string): Promise<{ ok: boolean; error?: string }> => {
    if (!chave || chave === CHAVE_PRINCIPAL) return { ok: false, error: 'A primeira impressora não se remove: troque qual é, se precisar.' }
    const extras = state.get().extras
    if (!extras.some((e) => e.chave === chave)) return { ok: true }
    for (const conn of connections.values()) {
      try {
        await conn.endpoints.removerImpressora(chave)
      } catch (err) {
        state.pushLog({
          time: nowLogTime(),
          level: 'warn',
          message: `Não deu para tirar a impressora da loja: ${err instanceof Error ? err.message : String(err)}`
        })
      }
    }
    try {
      await salvarExtras(extras.filter((e) => e.chave !== chave))
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
    const { [chave]: _removida, ...nomes } = state.get().nomesDasImpressoras
    state.setNomesDasImpressoras(nomes)
    void sincronizarImpressoras()
    return { ok: true }
  })

  ipcMain.handle(
    'agent:renomearImpressora',
    async (_e, chave: string, nome: string): Promise<{ ok: boolean; nome?: string; error?: string }> => {
      const limpo = String(nome ?? '').trim().replace(/\s+/g, ' ')
      if (!limpo) return { ok: false, error: 'Escreva o nome da impressora.' }
      if (limpo.length > 30) return { ok: false, error: 'O nome da impressora vai até 30 letras.' }
      if (connections.size === 0) return { ok: false, error: 'Conecte a loja para trocar o nome.' }
      await sincronizarImpressoras()
      let primeiroErro: string | null = null
      let salvo: string | null = null
      for (const conn of connections.values()) {
        try {
          const r = await conn.endpoints.renomearImpressora(chave, limpo)
          salvo = salvo ?? r.nome
        } catch (err) {
          const status = (err as { status?: number })?.status
          primeiroErro =
            primeiroErro ??
            (status === 409
              ? 'Já existe uma impressora com esse nome na loja.'
              : status === 404
                ? 'Escolha a impressora (o nome vem depois que ela imprime pela loja).'
                : erroDaApi(err))
        }
      }
      if (!salvo) return { ok: false, error: primeiroErro ?? 'Não deu para trocar o nome.' }
      state.setNomesDasImpressoras({ ...state.get().nomesDasImpressoras, [chave]: salvo })
      return { ok: true, nome: salvo }
    }
  )

  ipcMain.handle('agent:listSpoolerPrinters', async (): Promise<DiscoveredSpoolerPrinter[]> => {
    try {
      return await listSpoolerPrinters()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      state.pushLog({
        time: nowLogTime(),
        level: 'warn',
        message: `Listagem spooler falhou: ${msg}`
      })
      return []
    }
  })

}

function erroDaApi(err: unknown): string {
  const corpo = (err as { bodyText?: unknown })?.bodyText
  if (typeof corpo === 'string') {
    try {
      const msg = (JSON.parse(corpo) as { error?: unknown }).error
      if (typeof msg === 'string' && msg) return msg
    } catch {
      /* corpo sem JSON */
    }
  }
  return err instanceof Error ? err.message : String(err)
}

/** A mesma impressora em duas abas dividia e repetia os pedidos (Casa Doce, #1108): devolve o nome da aba que já a usa. */
function impressoraNoMesmoAlvo(snap: AgentSnapshot, config: PrinterConfig, chave: string): string | null {
  const alvo = alvoDaImpressora(config)
  if (!alvo) return null
  const todas = [{ chave: CHAVE_PRINCIPAL, config: snap.printer }, ...snap.extras]
  const posicao = todas.findIndex((i) => i.chave !== chave && alvoDaImpressora(i.config) === alvo)
  if (posicao < 0) return null
  return snap.nomesDasImpressoras[todas[posicao]!.chave] ?? nomeDeFabrica(posicao)
}

