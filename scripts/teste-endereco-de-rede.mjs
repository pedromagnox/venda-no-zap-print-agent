import { test } from 'node:test'
import assert from 'node:assert/strict'
import { describeHostIssue, isPrinterConfigured } from '../src/renderer/lib/printerConfig.ts'

const INCOMPLETO = 'IP incompleto ou errado. Ele tem 4 números separados por ponto, como 192.168.0.100.'

test('IP incompleto ou com parte a mais é recusado', () => {
  for (const host of ['192.168.1', '192.168.', '192', '192168', '1', '1884158', '10.0.26100.9711', '250.906.0815', '250.', '192.168.0.100.', '.192.168.0.100']) {
    assert.equal(describeHostIssue(host), INCOMPLETO, host)
    assert.equal(isPrinterConfigured({ type: 'network', host, port: 9100 }), false, host)
  }
})

test('IP inteiro, nome de host e vazio seguem como antes', () => {
  for (const host of ['192.168.0.100', ' 192.168.15.202 ', '10.0.0.1', 'impressora.local', 'pos-58', 'OIA-8388', 'minhaloja-printer']) {
    assert.equal(describeHostIssue(host), null, host)
    assert.equal(isPrinterConfigured({ type: 'network', host, port: 9100 }), true, host)
  }
  assert.equal(describeHostIssue(''), null)
  assert.equal(describeHostIssue(undefined), null)
})

test('as mensagens de antes não mudam', () => {
  assert.equal(describeHostIssue('2292023110'), 'Parece um IP sem os pontos. Use o formato 192.168.0.100.')
  assert.equal(describeHostIssue('250.906.0.815'), 'IP inválido — cada parte deve estar entre 0 e 255.')
  assert.equal(describeHostIssue('DC:'), 'Formato inválido. Use um IP (192.168.0.100) ou nome de host (impressora.local).')
})
