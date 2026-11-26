import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { parseNaturalLanguageCommand } from '../agent/scanner.mjs'

describe('Meridian HSK Conversational Trading Copilot Parser', () => {
  it('1. Parses risk preset + explicit numeric overrides in one sentence', () => {
    const res = parseNaturalLanguageCommand(
      'Switch to conservative mode, set max position to 8%, stop-loss to 1.8%, cooldown 45s',
      {}
    )
    assert.equal(res.updates.riskProfile, 'Conservative')
    assert.equal(res.updates.maxTradePct, 8)
    assert.equal(res.updates.stopLossPct, 1.8)
    assert.equal(res.updates.cooldownSec, 45)
  })

  it('2. Parses target asset switches and spread scan intent', () => {
    const res = parseNaturalLanguageCommand(
      'Focus target assets on WHSK/USDT and WETH/WHSK and scan HSKSwap spreads now',
      {}
    )
    assert.deepEqual(res.updates.targetAssets, ['WHSK/USDT', 'WHSK/WETH'])
    assert.ok(res.actions.includes('SCAN'))
  })

  it('3. Recognizes guardrail stress-test, stop-loss crash test, and pause/resume commands', () => {
    const r1 = parseNaturalLanguageCommand('Simulate a 40% oversized trade to test the guardrail', {})
    assert.ok(r1.actions.includes('TEST_OVERSIZE'))
    const r2 = parseNaturalLanguageCommand('Trigger flash crash stop-loss stress test', {})
    assert.ok(r2.actions.includes('TEST_STOPLOSS'))
    const r3 = parseNaturalLanguageCommand('Emergency kill-switch pause trading now', {})
    assert.ok(r3.actions.includes('PAUSE'))
    const r4 = parseNaturalLanguageCommand('Show my positions and real-time PnL', {})
    assert.ok(r4.actions.includes('SHOW_PNL'))
  })

  it('4. Clamps extreme user inputs safely to on-chain RiskPolicy ceilings', () => {
    const res = parseNaturalLanguageCommand('Set max position to 95%, slippage to 50%, stop-loss to 80%', {})
    assert.equal(res.updates.maxTradePct, 50)
    assert.equal(res.updates.maxSlippagePct, 10)
    assert.equal(res.updates.stopLossPct, 20)
  })
})
