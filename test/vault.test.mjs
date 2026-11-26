import { describe, it, before } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ethers } from 'ethers'
import { createVM, runTx } from '@ethereumjs/vm'
import { createCustomCommon, Mainnet, Hardfork } from '@ethereumjs/common'
import { createLegacyTx } from '@ethereumjs/tx'
import { createAddressFromString, createZeroAddress, createAccount, hexToBytes, bytesToHex } from '@ethereumjs/util'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const loadArtifact = name => JSON.parse(readFileSync(join(ROOT, 'artifacts', `${name}.json`), 'utf8'))

const CHAIN_ID = 133n // HashKey Chain Testnet

class LocalEvmHarness {
  constructor(vm, common) {
    this.vm = vm
    this.common = common
    this.nonces = new Map()
    this.timestamp = 1795660000n
  }

  static async create() {
    const common = createCustomCommon({ chainId: Number(CHAIN_ID), networkId: Number(CHAIN_ID) }, Mainnet, { hardfork: Hardfork.Paris })
    const vm = await createVM({ common })
    return new LocalEvmHarness(vm, common)
  }

  async fund(wallet, ethAmount = 100n * 10n ** 18n) {
    const addr = createAddressFromString(wallet.address)
    await this.vm.stateManager.putAccount(addr, createAccount({ balance: ethAmount, nonce: 0n }))
    this.nonces.set(wallet.address.toLowerCase(), 0n)
  }

  advanceTime(seconds) {
    this.timestamp += BigInt(seconds)
  }

  async sendTx(wallet, { to = undefined, data = '0x', value = 0n }) {
    const key = wallet.address.toLowerCase()
    const nonce = this.nonces.get(key) ?? 0n
    this.nonces.set(key, nonce + 1n)
    const tx = createLegacyTx(
      {
        nonce,
        gasPrice: 1_000_000_000n,
        gasLimit: 8_000_000n,
        to: to ? createAddressFromString(to) : undefined,
        value,
        data: hexToBytes(data),
      },
      { common: this.common }
    ).sign(hexToBytes(wallet.privateKey))

    const block = {
      common: this.common,
      header: {
        common: this.common,
        timestamp: this.timestamp,
        number: 100n,
        gasLimit: 30_000_000n,
        baseFeePerGas: 1_000_000_000n,
        coinbase: createZeroAddress(),
        difficulty: 0n,
        prevRandao: new Uint8Array(32),
        calcNextBaseFee: () => 1_000_000_000n,
        getBlobGasPrice: () => 1n,
      },
    }
    const res = await runTx(this.vm, {
      tx,
      block,
      skipBalance: false,
      skipNonce: false,
    })
    return res
  }

  async deploy(wallet, artifact, args = []) {
    const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode)
    const deployTx = await factory.getDeployTransaction(...args)
    const res = await this.sendTx(wallet, { data: deployTx.data })
    if (res.execResult.exceptionError) {
      throw new Error(`Deploy ${artifact.contractName} failed: ${res.execResult.exceptionError.error}`)
    }
    return {
      address: res.createdAddress.toString(),
      iface: new ethers.Interface(artifact.abi),
    }
  }

  async call(to, iface, fn, args = []) {
    const data = iface.encodeFunctionData(fn, args)
    const res = await this.vm.evm.runCall({
      to: createAddressFromString(to),
      data: hexToBytes(data),
      gasLimit: 3_000_000n,
      block: {
        header: {
          timestamp: this.timestamp,
          number: 100n,
          gasLimit: 30_000_000n,
          baseFeePerGas: 1_000_000_000n,
          coinbase: createZeroAddress(),
          difficulty: 0n,
          prevRandao: new Uint8Array(32),
        },
      },
    })
    if (res.execResult.exceptionError) {
      throw new Error(`Call ${fn} reverted: ${res.execResult.exceptionError.error}`)
    }
    return iface.decodeFunctionResult(fn, bytesToHex(res.execResult.returnValue))
  }

  async exec(wallet, to, iface, fn, args = []) {
    const data = iface.encodeFunctionData(fn, args)
    const res = await this.sendTx(wallet, { to, data })
    if (res.execResult.exceptionError) {
      let decoded = res.execResult.exceptionError.error
      try {
        const retHex = bytesToHex(res.execResult.returnValue)
        if (retHex && retHex !== '0x') {
          const parsed = iface.parseError(retHex)
          if (parsed) decoded = parsed.name
        }
      } catch {}
      const err = new Error(`Tx ${fn} reverted with ${decoded}`)
      err.revertName = decoded
      throw err
    }
    return res
  }
}

async function signIntent(signer, vaultAddress, intent) {
  const domain = {
    name: 'MeridianTradingVault',
    version: '1',
    chainId: CHAIN_ID,
    verifyingContract: vaultAddress,
  }
  const types = {
    TradeIntent: [
      { name: 'router', type: 'address' },
      { name: 'tokenIn', type: 'address' },
      { name: 'tokenOut', type: 'address' },
      { name: 'fee', type: 'uint24' },
      { name: 'amountIn', type: 'uint256' },
      { name: 'quotedOut', type: 'uint256' },
      { name: 'minAmountOut', type: 'uint256' },
      { name: 'spreadBps', type: 'int256' },
      { name: 'deadline', type: 'uint256' },
      { name: 'nonce', type: 'uint256' },
      { name: 'strategyTag', type: 'bytes32' },
    ],
  }
  return signer.signTypedData(domain, types, intent)
}

describe('MeridianTradingVault (Real Compiled Solidity on EthereumJS EVM, HashKey Chain 133)', () => {
  let evm, owner, agent, attacker
  let whsk, usdt, rogueToken, router, vault
  const strategyTag = ethers.encodeBytes32String('ARB_WHSK_USDT')

  before(async () => {
    evm = await LocalEvmHarness.create()
    owner = new ethers.Wallet('0x' + '11'.repeat(32))
    agent = new ethers.Wallet('0x' + '22'.repeat(32))
    attacker = new ethers.Wallet('0x' + '33'.repeat(32))
    await evm.fund(owner)
    await evm.fund(agent)
    await evm.fund(attacker)

    const erc20Art = loadArtifact('MockERC20')
    const routerArt = loadArtifact('MockHSKSwapRouter')
    const vaultArt = loadArtifact('MeridianTradingVault')

    whsk = await evm.deploy(owner, erc20Art, ['Wrapped HSK', 'WHSK', 18])
    usdt = await evm.deploy(owner, erc20Art, ['Tether USD', 'USDT', 6])
    rogueToken = await evm.deploy(owner, erc20Art, ['Rogue Token', 'RUG', 18])
    router = await evm.deploy(owner, routerArt)

    const initialPolicy = {
      maxTradeBps: 1500,     // 15% max position
      maxSlippageBps: 100,   // 1% max slippage
      maxDailyLossBps: 300,  // 3% daily drawdown circuit breaker
      stopLossBps: 250,      // 2.5% stop-loss threshold
      cooldownSeconds: 30,   // 30s cooldown
      maxDailyTrades: 20,
      paused: false,
    }
    vault = await evm.deploy(owner, vaultArt, [agent.address, initialPolicy])

    // Allowlist WHSK, USDT, and HSKSwap router
    await evm.exec(owner, vault.address, vault.iface, 'setAllowlistedToken', [whsk.address, true])
    await evm.exec(owner, vault.address, vault.iface, 'setAllowlistedToken', [usdt.address, true])
    await evm.exec(owner, vault.address, vault.iface, 'setAllowlistedRouter', [router.address, true])

    // Mint 10,000 WHSK to owner -> deposit into vault; mint liquidity to router
    const vaultFunding = 10_000n * 10n ** 18n
    await evm.exec(owner, whsk.address, whsk.iface, 'mint', [owner.address, vaultFunding])
    await evm.exec(owner, whsk.address, whsk.iface, 'approve', [vault.address, vaultFunding])
    await evm.exec(owner, vault.address, vault.iface, 'deposit', [whsk.address, vaultFunding])

    // Router liquidity: 100,000 USDT + 100,000 WHSK; rate: 1 WHSK = 0.08 USDT (scaled by 1e18 -> 0.08 * 1e6 / 1e18 * 1e18 = 8e4)
    await evm.exec(owner, usdt.address, usdt.iface, 'mint', [router.address, 100_000n * 10n ** 6n])
    await evm.exec(owner, whsk.address, whsk.iface, 'mint', [router.address, 100_000n * 10n ** 18n])
    // For clean unit math, set rateE18 = 80_000n (1e18 WHSK -> 80,000 micro-USDT = 0.08 USDT)
    await evm.exec(owner, router.address, router.iface, 'setRate', [80_000n, 0n])
  })

  it('1. Executes EIP-712 signed swap within guardrails and resets ERC-20 allowance to 0', async () => {
    const amountIn = 1_000n * 10n ** 18n // 10% of 10,000 WHSK (< 15% cap)
    const quotedOut = 80_000_000n        // 80 USDT
    const minAmountOut = 79_200_000n     // 1% slippage floor
    const intent = {
      router: router.address,
      tokenIn: whsk.address,
      tokenOut: usdt.address,
      fee: 3000,
      amountIn,
      quotedOut,
      minAmountOut,
      spreadBps: 135n,
      deadline: evm.timestamp + 300n,
      nonce: 1n,
      strategyTag,
    }
    const sig = await signIntent(agent, vault.address, intent)
    await evm.exec(agent, vault.address, vault.iface, 'executeGuardedSwap', [intent, sig])

    const [usdtBal] = await evm.call(usdt.address, usdt.iface, 'balanceOf', [vault.address])
    const [residualAllowance] = await evm.call(whsk.address, whsk.iface, 'allowance', [vault.address, router.address])
    const [trades] = await evm.call(vault.address, vault.iface, 'totalExecutedTrades')

    assert.equal(usdtBal, 80_000_000n)
    assert.equal(residualAllowance, 0n, 'ERC-20 router allowance MUST reset to 0 after swap')
    assert.equal(trades, 1n)
  })

  it('2. Blocks replay attack with already-used EIP-712 nonce', async () => {
    evm.advanceTime(40)
    const intent = {
      router: router.address,
      tokenIn: whsk.address,
      tokenOut: usdt.address,
      fee: 3000,
      amountIn: 500n * 10n ** 18n,
      quotedOut: 40_000_000n,
      minAmountOut: 39_600_000n,
      spreadBps: 90n,
      deadline: evm.timestamp + 300n,
      nonce: 1n, // Reused!
      strategyTag,
    }
    const sig = await signIntent(agent, vault.address, intent)
    await assert.rejects(
      () => evm.exec(agent, vault.address, vault.iface, 'executeGuardedSwap', [intent, sig]),
      err => err.revertName === 'ErrNonceUsed'
    )
  })

  it('3. Blocks oversized trade exceeding maxTradeBps (15% cap)', async () => {
    const amountIn = 3_000n * 10n ** 18n // 33% of remaining 9,000 WHSK (> 15% cap)
    const intent = {
      router: router.address,
      tokenIn: whsk.address,
      tokenOut: usdt.address,
      fee: 3000,
      amountIn,
      quotedOut: 240_000_000n,
      minAmountOut: 237_600_000n,
      spreadBps: 120n,
      deadline: evm.timestamp + 300n,
      nonce: 2n,
      strategyTag,
    }
    const sig = await signIntent(agent, vault.address, intent)
    await assert.rejects(
      () => evm.exec(agent, vault.address, vault.iface, 'executeGuardedSwap', [intent, sig]),
      err => err.revertName === 'ErrMaxPositionExceeded'
    )
  })

  it('4. Blocks trade with loose slippage floor and blocks live sandwich slippage attack', async () => {
    // 4a: Loose slippage floor in intent
    const looseIntent = {
      router: router.address,
      tokenIn: whsk.address,
      tokenOut: usdt.address,
      fee: 3000,
      amountIn: 500n * 10n ** 18n,
      quotedOut: 40_000_000n,
      minAmountOut: 35_000_000n, // 12.5% slippage > 1% policy cap!
      spreadBps: 50n,
      deadline: evm.timestamp + 300n,
      nonce: 3n,
      strategyTag,
    }
    const looseSig = await signIntent(agent, vault.address, looseIntent)
    await assert.rejects(
      () => evm.exec(agent, vault.address, vault.iface, 'executeGuardedSwap', [looseIntent, looseSig]),
      err => err.revertName === 'ErrSlippageFloorTooLoose'
    )

    // 4b: Simulated 2.5% MEV sandwich attack on router reverts on-chain
    await evm.exec(owner, router.address, router.iface, 'setRate', [80_000n, 250n]) // 2.5% adverse slippage
    const tightIntent = {
      ...looseIntent,
      minAmountOut: 39_600_000n, // 1% floor
      nonce: 4n,
    }
    const tightSig = await signIntent(agent, vault.address, tightIntent)
    await assert.rejects(
      () => evm.exec(agent, vault.address, vault.iface, 'executeGuardedSwap', [tightIntent, tightSig]),
      err => err.revertName === 'ErrSlippageExceeded'
    )
    // Restore router slippage to 0
    await evm.exec(owner, router.address, router.iface, 'setRate', [80_000n, 0n])
  })

  it('5. Enforces strict cooldown between trades', async () => {
    const intentA = {
      router: router.address,
      tokenIn: whsk.address,
      tokenOut: usdt.address,
      fee: 3000,
      amountIn: 500n * 10n ** 18n,
      quotedOut: 40_000_000n,
      minAmountOut: 39_600_000n,
      spreadBps: 110n,
      deadline: evm.timestamp + 300n,
      nonce: 5n,
      strategyTag,
    }
    await evm.exec(agent, vault.address, vault.iface, 'executeGuardedSwap', [intentA, await signIntent(agent, vault.address, intentA)])

    // Immediate second trade within 30s cooldown MUST revert
    evm.advanceTime(10)
    const intentB = { ...intentA, nonce: 6n, deadline: evm.timestamp + 300n }
    const sigB = await signIntent(agent, vault.address, intentB)
    await assert.rejects(
      () => evm.exec(agent, vault.address, vault.iface, 'executeGuardedSwap', [intentB, sigB]),
      err => err.revertName === 'ErrCooldownActive'
    )
  })

  it('6. Rejects unauthorized signer, non-allowlisted token, and agent withdrawal attempts', async () => {
    evm.advanceTime(40)
    // Attacker signature
    const badSigIntent = {
      router: router.address,
      tokenIn: whsk.address,
      tokenOut: usdt.address,
      fee: 3000,
      amountIn: 500n * 10n ** 18n,
      quotedOut: 40_000_000n,
      minAmountOut: 39_600_000n,
      spreadBps: 80n,
      deadline: evm.timestamp + 300n,
      nonce: 7n,
      strategyTag,
    }
    const badSig = await signIntent(attacker, vault.address, badSigIntent)
    await assert.rejects(
      () => evm.exec(attacker, vault.address, vault.iface, 'executeGuardedSwap', [badSigIntent, badSig]),
      err => err.revertName === 'ErrInvalidSignature'
    )

    // Non-allowlisted rogue token
    const rogueIntent = { ...badSigIntent, tokenOut: rogueToken.address, nonce: 8n }
    const rogueSig = await signIntent(agent, vault.address, rogueIntent)
    await assert.rejects(
      () => evm.exec(agent, vault.address, vault.iface, 'executeGuardedSwap', [rogueIntent, rogueSig]),
      err => err.revertName === 'ErrTokenNotAllowed'
    )

    // Agent can NEVER withdraw funds
    await assert.rejects(
      () => evm.exec(agent, vault.address, vault.iface, 'withdraw', [usdt.address, agent.address, 1_000_000n]),
      err => err.revertName === 'ErrNotOwner'
    )
  })

  it('7. Fires defensive Stop-Loss Exit on -3.5% drawdown and trips Daily Circuit Breaker', async () => {
    // Reject false stop-loss (< 2.5% threshold)
    const slIntent = {
      router: router.address,
      tokenIn: whsk.address,
      tokenOut: usdt.address,
      fee: 3000,
      amountIn: 2_000n * 10n ** 18n, // > 15% cap, allowed ONLY during valid stop-loss
      quotedOut: 160_000_000n,
      minAmountOut: 156_800_000n, // 2% emergency exit floor
      spreadBps: -350n,
      deadline: evm.timestamp + 300n,
      nonce: 9n,
      strategyTag: ethers.encodeBytes32String('STOP_LOSS_EXIT'),
    }
    const slSig = await signIntent(agent, vault.address, slIntent)
    await assert.rejects(
      () => evm.exec(agent, vault.address, vault.iface, 'executeStopLossExit', [slIntent, 150n, slSig]),
      err => err.revertName === 'ErrStopLossConditionNotMet'
    )

    // Execute real -3.5% (350 bps) stop-loss exit -> succeeds AND trips 300 bps daily drawdown breaker!
    const validSlIntent = { ...slIntent, nonce: 10n }
    const validSlSig = await signIntent(agent, vault.address, validSlIntent)
    await evm.exec(agent, vault.address, vault.iface, 'executeStopLossExit', [validSlIntent, 350n, validSlSig])

    const pol = await evm.call(vault.address, vault.iface, 'policy')
    assert.equal(pol.paused, true, 'Daily drawdown breaker (>300 bps) MUST auto-pause the vault')

    // Any subsequent normal trade is blocked while paused
    evm.advanceTime(120)
    const postBreaker = {
      router: router.address,
      tokenIn: whsk.address,
      tokenOut: usdt.address,
      fee: 3000,
      amountIn: 100n * 10n ** 18n,
      quotedOut: 8_000_000n,
      minAmountOut: 7_920_000n,
      spreadBps: 100n,
      deadline: evm.timestamp + 300n,
      nonce: 11n,
      strategyTag,
    }
    const postSig = await signIntent(agent, vault.address, postBreaker)
    await assert.rejects(
      () => evm.exec(agent, vault.address, vault.iface, 'executeGuardedSwap', [postBreaker, postSig]),
      err => err.revertName === 'ErrPaused'
    )

    // Only owner can unpause and withdraw capital cleanly
    await assert.rejects(() => evm.exec(agent, vault.address, vault.iface, 'unpause'), err => err.revertName === 'ErrNotOwner')
    await evm.exec(owner, vault.address, vault.iface, 'unpause')
    await evm.exec(owner, vault.address, vault.iface, 'withdraw', [usdt.address, owner.address, 50_000_000n])
    const [ownerUsdt] = await evm.call(usdt.address, usdt.iface, 'balanceOf', [owner.address])
    assert.equal(ownerUsdt, 50_000_000n)
  })
})
