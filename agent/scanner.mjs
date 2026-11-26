/**
 * Meridian HSK Live On-Chain Pool Scanner & Autonomous Arbitrage / Risk Engine
 * Reads real live HashKey Chain Mainnet (177) & Testnet (133) RPC pools directly via JSON-RPC eth_call.
 */

export const HASHKEY_MAINNET_RPC = 'https://mainnet.hsk.xyz'
export const HASHKEY_TESTNET_RPC = 'https://testnet.hsk.xyz'

export const HASHKEY_CONTRACTS = {
  mainnet: {
    chainId: 177,
    explorer: 'https://explorer.hsk.xyz',
    tokens: {
      WHSK: { address: '0xB210D2120d57b758EE163cFfb43e73728c471Cf1', decimals: 18 },
      USDT: { address: '0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029', decimals: 6 },
      USDC: { address: '0x054ed45810DbBAb8B27668922D110669c9D88D0a', decimals: 6 },
      WETH: { address: '0xefd4bC9afD210517803f293ABABd701CaeeCdfd0', decimals: 18 },
      WBTC: { address: '0x6119ca49a79f5825c8b345f8d7ac36b272565b14', decimals: 8 },
    },
    pools: [
      { id: 'hyperindex-whsk-usdt', dex: 'HyperIndex', pair: 'WHSK/USDT', address: '0xf8365695ccc4fca53241d7d42bbdc3b2e7d43ae4', d0: 18, d1: 6, feeBps: 30 },
      { id: 'woofswap-whsk-usdt', dex: 'WoofSwap', pair: 'WHSK/USDT', address: '0x340bdfc78724b3c4e28385462d9a36d469ad047b', d0: 18, d1: 6, feeBps: 30 },
      { id: 'hyperindex-whsk-weth', dex: 'HyperIndex', pair: 'WHSK/WETH', address: '0x711d26aa3ff64dd9dc5fa22b7c64c26c1b28f8f2', d0: 18, d1: 18, feeBps: 30 },
    ],
  },
  testnet: {
    chainId: 133,
    explorer: 'https://testnet-explorer.hsk.xyz',
    swapRouter02: '0xa6914E66690c6794244B5f66a09eAEbf66254237',
    v3Factory: '0x2dc2c21d1049f786c535bf9d45f999db5474f3a0',
    whsk: '0xca8aaceec5db1e91b9ed3a344ba026c4a2b3ebf6',
  },
}

async function rpcCall(rpcUrl, method, params) {
  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  const data = await res.json()
  if (data.error) throw new Error(data.error.message || 'RPC error')
  return data.result
}

export async function scanLiveHashKeyMarkets() {
  const [blockHex, gasHex, testnetBlockHex] = await Promise.all([
    rpcCall(HASHKEY_MAINNET_RPC, 'eth_blockNumber', []),
    rpcCall(HASHKEY_MAINNET_RPC, 'eth_gasPrice', []),
    rpcCall(HASHKEY_TESTNET_RPC, 'eth_blockNumber', []).catch(() => '0x0'),
  ])

  const pools = await Promise.all(
    HASHKEY_CONTRACTS.mainnet.pools.map(async pool => {
      // getReserves() = 0x0902f1ac
      const raw = await rpcCall(HASHKEY_MAINNET_RPC, 'eth_call', [{ to: pool.address, data: '0x0902f1ac' }, 'latest'])
      const r0 = Number(BigInt('0x' + raw.slice(2, 66))) / 10 ** pool.d0
      const r1 = Number(BigInt('0x' + raw.slice(66, 130))) / 10 ** pool.d1
      const lastUpdate = Number(BigInt('0x' + raw.slice(130, 194)))
      const spot = r0 > 0 ? r1 / r0 : 0
      return { ...pool, reserve0: r0, reserve1: r1, spot, lastUpdate }
    })
  )

  const hyperUsdt = pools.find(p => p.id === 'hyperindex-whsk-usdt')
  const woofUsdt = pools.find(p => p.id === 'woofswap-whsk-usdt')
  const hyperWeth = pools.find(p => p.id === 'hyperindex-whsk-weth')

  const crossDexSpreadBps =
    hyperUsdt && woofUsdt && hyperUsdt.spot > 0
      ? Math.round(((woofUsdt.spot - hyperUsdt.spot) / hyperUsdt.spot) * 10000)
      : 0
  const roundTripFeeBps = 60 // 2 x 30 bps AMM swap fees
  const netArbEdgeBps = Math.abs(crossDexSpreadBps) - roundTripFeeBps

  const impliedEthUsd = hyperUsdt && hyperWeth && hyperWeth.spot > 0 ? hyperUsdt.spot / hyperWeth.spot : 0

  return {
    scannedAt: new Date().toISOString(),
    mainnetBlock: parseInt(blockHex, 16),
    testnetBlock: parseInt(testnetBlockHex, 16),
    gasGwei: Number(BigInt(gasHex)) / 1e9,
    pools,
    signals: {
      crossDexSpreadBps,
      roundTripFeeBps,
      netArbEdgeBps,
      arbDirection: crossDexSpreadBps >= 0 ? 'BUY HyperIndex -> SELL WoofSwap (WHSK/USDT)' : 'BUY WoofSwap -> SELL HyperIndex (WHSK/USDT)',
      actionable: netArbEdgeBps >= 25,
      impliedEthUsd: Number(impliedEthUsd.toFixed(2)),
    },
  }
}

export function parseNaturalLanguageCommand(input, state) {
  const text = String(input || '').trim()
  const lower = text.toLowerCase()
  const updates = {}
  const actions = []

  // Risk presets
  if (/\bconservative\b|\blow risk\b|\bsafe\b/.test(lower)) {
    Object.assign(updates, { riskProfile: 'Conservative', maxTradePct: 5, stopLossPct: 1.5, maxDailyLossPct: 2.0, cooldownSec: 60, maxSlippagePct: 0.5 })
  } else if (/\baggressive\b|\bhigh risk\b/.test(lower)) {
    Object.assign(updates, { riskProfile: 'Aggressive', maxTradePct: 25, stopLossPct: 4.0, maxDailyLossPct: 6.0, cooldownSec: 15, maxSlippagePct: 1.5 })
  } else if (/\bbalanced\b|\bmoderate\b/.test(lower)) {
    Object.assign(updates, { riskProfile: 'Balanced', maxTradePct: 15, stopLossPct: 2.5, maxDailyLossPct: 3.0, cooldownSec: 30, maxSlippagePct: 1.0 })
  }

  // Explicit numeric parameter overrides
  const posMatch = lower.match(/(?:max\s*position|position\s*size|cap|size)\s*(?:to|=|:)?\s*(\d+(?:\.\d+)?)\s*%/)
  if (posMatch) updates.maxTradePct = Math.min(50, Math.max(1, parseFloat(posMatch[1])))

  const slMatch = lower.match(/(?:stop[\s-]*loss|sl)\s*(?:to|=|:)?\s*(\d+(?:\.\d+)?)\s*%/)
  if (slMatch) updates.stopLossPct = Math.min(20, Math.max(0.5, parseFloat(slMatch[1])))

  const dlMatch = lower.match(/(?:daily\s*loss|drawdown|breaker)\s*(?:to|=|:)?\s*(\d+(?:\.\d+)?)\s*%/)
  if (dlMatch) updates.maxDailyLossPct = Math.min(20, Math.max(0.5, parseFloat(dlMatch[1])))

  const slipMatch = lower.match(/(?:slippage)\s*(?:to|=|:)?\s*(\d+(?:\.\d+)?)\s*%/)
  if (slipMatch) updates.maxSlippagePct = Math.min(10, Math.max(0.1, parseFloat(slipMatch[1])))

  const cdMatch = lower.match(/(?:cooldown|frequency|interval|every)\s*(?:to|=|:)?\s*(\d+)\s*(?:s|sec|seconds)?/)
  if (cdMatch) updates.cooldownSec = Math.min(600, Math.max(5, parseInt(cdMatch[1], 10)))

  // Target assets
  const pairTokens = []
  if (/whsk\/usdt|hsk\/usdt/.test(lower)) pairTokens.push('WHSK/USDT')
  if (/whsk\/usdc|hsk\/usdc/.test(lower)) pairTokens.push('WHSK/USDC')
  if (/weth\/whsk|whsk\/weth|eth\/hsk/.test(lower)) pairTokens.push('WHSK/WETH')
  if (/wbtc\/usdt|btc/.test(lower)) pairTokens.push('WBTC/USDT')
  if (pairTokens.length && /target|asset|pair|switch|trade|focus|only/.test(lower)) {
    updates.targetAssets = pairTokens
  }

  // Actions
  if (/pause|halt|kill[\s-]*switch|stop\s+trading/.test(lower)) actions.push('PAUSE')
  if (/resume|unpause|start\s+auto|enable\s+auto/.test(lower)) actions.push('RESUME')
  if (/scan|spread|arb|opportunity|market/.test(lower)) actions.push('SCAN')
  if (/oversize|40%|attack|violat|guardrail\s*test/.test(lower)) actions.push('TEST_OVERSIZE')
  if (/flash\s*crash|stress|trigger\s*stop[\s-]*loss/.test(lower)) actions.push('TEST_STOPLOSS')
  if (/execute|buy|sell|rebalance|trade\s+now/.test(lower) && !actions.includes('TEST_OVERSIZE')) actions.push('EXECUTE_SIGNAL')
  if (/position|pnl|portfolio|balance|status|report/.test(lower)) actions.push('SHOW_PNL')

  return { updates, actions, raw: text, current: state }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const report = await scanLiveHashKeyMarkets()
  console.log(JSON.stringify(report, null, 2))
}
