# Meridian HSK — Autonomous Guardrailed AI Trading Agent & Terminal for HashKey Chain

> **HSK Chain Horizon Hackathon · Seoul — Track 1: AI Agent Trading**
> Live Institutional Terminal: **https://loganz2.github.io/meridian-hsk/**
> Demo Video (1280×720 H.264): **https://loganz2.github.io/meridian-hsk/meridian_hsk_demo.mp4**

**Meridian HSK** is an autonomous, non-custodial AI trading agent and institutional command terminal built specifically for **HSKSwap** and DEX liquidity on **HashKey Chain** (`Mainnet Chain ID 177` & `Testnet Chain ID 133`). It pairs **real-time on-chain JSON-RPC pool monitoring** (`eth_call(getReserves)`) and **cross-DEX arbitrage detection** with **six hard-coded Solidity smart-contract risk invariants** (`MeridianTradingVault.sol`) that the AI agent can never bypass—even if an LLM prompt is compromised or market conditions flash-crash.

---

## Key Capabilities

1. **Live HashKey Chain On-Chain Telemetry (`Mainnet 177` + `Testnet 133`)**
   - Queries live reserves directly via JSON-RPC `eth_call(getReserves)` against verified HashKey Mainnet pools (`HyperIndex WHSK/USDT`, `WoofSwap WHSK/USDT`, `HyperIndex WHSK/WETH`) and monitors real-time block height & gas price.
   - Computes real-time **cross-DEX spreads (bps)**, **round-trip AMM fee breakeven (60 bps)**, **net actionable arbitrage edge**, and **implied WETH/USD cross-rates**.
   - Targets verified HashKey Chain Testnet **HSKSwap V3 `SwapRouter02`** (`0xa6914E66690c6794244B5f66a09eAEbf66254237`, factory `0x2dc2c21d1049f786c535bf9d45f999db5474f3a0`) and official HashKey Mainnet tokens (`WHSK`, `USDT`, `USDC`, `WETH`, `WBTC`).

2. **6 Hard On-Chain Risk Invariants (`contracts/MeridianTradingVault.sol`, solc 0.8.24)**
   - **Max Position Cap (`maxTradeBps`)**: Hard upper bound on any swap relative to vault token balance (`ErrMaxPositionExceeded`).
   - **Slippage Floor & Sandwich Defense (`maxSlippageBps` + `minAmountOut`)**: Rejects loose intents (`ErrSlippageFloorTooLoose`) and reverts on-chain if actual fill suffers adverse MEV slippage (`ErrSlippageExceeded`).
   - **Daily Drawdown Circuit Breaker (`maxDailyLossBps`)**: Tracks cumulative daily loss bps and **automatically pauses the vault** (`CircuitBreakerTripped`) if breached; only the owner can call `unpause()`.
   - **Defensive Stop-Loss Exit (`executeStopLossExit`)**: Dedicated escape hatch that bypasses trade cooldown & normal cap *only* when measured drawdown exceeds `stopLossBps`, rotating volatile exposure into stablecoins during flash crashes.
   - **Execution Rate Limiter (`cooldownSeconds` + `maxDailyTrades`)**: Prevents runaway agent loops (`ErrCooldownActive`, `ErrMaxDailyTradesReached`).
   - **EIP-712 Intent Signatures + Strict Allowlists + Zero-Residual Approvals**: Every swap requires a fresh EIP-712 `TradeIntent` signature (`ErrNonceUsed`, `ErrInvalidSignature`), allowlisted router & tokens (`ErrTokenNotAllowed`, `ErrRouterNotAllowed`), and resets ERC-20 router allowance back to **`0` immediately after every swap**. The AI agent can never call `withdraw()` or loosen its own risk policy (`ErrNotOwner`).

3. **Conversational AI Trading Copilot & Institutional Terminal (`docs/`)**
   - Natural-language interface letting traders inspect **live positions & real-time PnL**, adjust **position size, trade frequency/cooldown, stop-loss, daily drawdown breaker, risk appetite presets, and target pairs**, scan live spreads, and stress-test guardrail vetoes & flash-crash stop-losses interactively.
   - Two-way sync between conversational commands, tactile Risk Policy HUD sliders, real-time HTML5 Canvas Equity/Spread chart, EIP-712 Decision & Veto Audit Log, and EIP-1193 MetaMask / OKX Agentic Wallet connector for HashKey Chain (`133` / `177`).

---

## Verified HashKey Chain Addresses Used

| Network | Component | Verified Contract Address |
|---|---|---|
| HashKey Mainnet (`177`) | `WHSK` | `0xB210D2120d57b758EE163cFfb43e73728c471Cf1` |
| HashKey Mainnet (`177`) | `USDT` (OptimismMintableERC20) | `0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029` |
| HashKey Mainnet (`177`) | `USDC` (Bridged USDC) | `0x054ed45810DbBAb8B27668922D110669c9D88D0a` |
| HashKey Mainnet (`177`) | `WETH` | `0xefd4bC9afD210517803f293ABABd701CaeeCdfd0` |
| HashKey Mainnet (`177`) | `WBTC` | `0x6119ca49a79f5825c8b345f8d7ac36b272565b14` |
| HashKey Mainnet (`177`) | HyperIndex `WHSK/USDT` Pool | `0xf8365695ccc4fca53241d7d42bbdc3b2e7d43ae4` |
| HashKey Mainnet (`177`) | WoofSwap `WHSK/USDT` Pool | `0x340bdfc78724b3c4e28385462d9a36d469ad047b` |
| HashKey Mainnet (`177`) | HyperIndex `WHSK/WETH` Pool | `0x711d26aa3ff64dd9dc5fa22b7c64c26c1b28f8f2` |
| HashKey Testnet (`133`) | HSKSwap V3 `SwapRouter02` | `0xa6914E66690c6794244B5f66a09eAEbf66254237` |
| HashKey Testnet (`133`) | HSKSwap V3 `Factory` | `0x2dc2c21d1049f786c535bf9d45f999db5474f3a0` |
| HashKey Testnet (`133`) | Testnet `WHSK` | `0xca8aaceec5db1e91b9ed3a344ba026c4a2b3ebf6` |

---

## Architecture

```
+------------------------------------------------------------------------+
|  Meridian HSK Institutional Web Terminal (GitHub Pages / EIP-1193)     |
|  [Equity/Spread Canvas] [Conversational AI Copilot] [Risk Policy HUD]  |
+-------------------+--------------------------------+-------------------+
                    | eth_call(getReserves)          | EIP-712 TradeIntent
                    v                                v
+------------------------------------+  +--------------------------------+
|  Live HashKey Chain RPC Scanner    |  |  MeridianTradingVault.sol      |
|  mainnet.hsk.xyz (177)             |  |  1. Max Position Cap (bps)     |
|  testnet.hsk.xyz (133)             |  |  2. Slippage Floor & Sandwich  |
|  - HyperIndex WHSK/USDT            |  |  3. Daily Drawdown Breaker     |
|  - WoofSwap WHSK/USDT (+135 bps)   |  |  4. Defensive Stop-Loss Exit   |
|  - HyperIndex WHSK/WETH            |  |  5. Cooldown + Trade Cap       |
+------------------------------------+  |  6. Allowlists + approve(0)    |
                                        +----------------+---------------+
                                                         | exactInputSingle
                                                         v
                                        +--------------------------------+
                                        |  HSKSwap V3 SwapRouter02       |
                                        |  0xa6914E...4237 (HashKey)     |
                                        +--------------------------------+
```

---

## Quick Start & Reproducible Verification

```bash
npm install
npm run compile      # Compiles MeridianTradingVault.sol with solc 0.8.24 (10,184 bytes)
npm test             # Runs 11/11 real in-process EthereumJS EVM & NLP parser tests
npm run agent:scan   # Polls live HashKey Mainnet (177) & Testnet (133) pool reserves & spreads
```

### Deploy to HashKey Chain Testnet (`133`) or Mainnet (`177`)

```bash
DEPLOYER_PRIVATE_KEY=0x... npm run deploy:testnet
DEPLOYER_PRIVATE_KEY=0x... npm run deploy:mainnet
```

---

## Visual Verification

| Live HashKey RPC Telemetry | Guarded Fill & 40% Oversize Veto | Flash-Crash Stop-Loss & Auto-Breaker |
|---|---|---|
| ![Live RPC](media/screen_1_live_rpc.png) | ![Guardrail Veto](media/screen_2_guardrail_veto.png) | ![Stop-Loss Breaker](media/screen_3_stoploss_breaker.png) |

---

## License

MIT
