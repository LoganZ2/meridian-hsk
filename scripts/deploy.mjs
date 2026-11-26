import { readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ethers } from 'ethers'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

const NETWORKS = {
  testnet: {
    name: 'HashKey Chain Testnet',
    chainId: 133,
    rpc: 'https://testnet.hsk.xyz',
    explorer: 'https://testnet-explorer.hsk.xyz',
    router: '0xa6914E66690c6794244B5f66a09eAEbf66254237',
    tokens: {
      WHSK: '0xca8aaceec5db1e91b9ed3a344ba026c4a2b3ebf6',
    },
  },
  mainnet: {
    name: 'HashKey Chain Mainnet',
    chainId: 177,
    rpc: 'https://mainnet.hsk.xyz',
    explorer: 'https://explorer.hsk.xyz',
    router: '0xa6914E66690c6794244B5f66a09eAEbf66254237',
    tokens: {
      WHSK: '0xB210D2120d57b758EE163cFfb43e73728c471Cf1',
      USDT: '0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029',
      USDC: '0x054ed45810DbBAb8B27668922D110669c9D88D0a',
      WETH: '0xefd4bC9afD210517803f293ABABd701CaeeCdfd0',
      WBTC: '0x6119ca49a79f5825c8b345f8d7ac36b272565b14',
    },
  },
}

async function main() {
  const netIdx = process.argv.indexOf('--network')
  const netKey = netIdx !== -1 ? process.argv[netIdx + 1] : 'testnet'
  const net = NETWORKS[netKey]
  if (!net) throw new Error(`Unknown network: ${netKey}`)

  const pk = process.env.DEPLOYER_PRIVATE_KEY
  if (!pk) {
    console.error('Set DEPLOYER_PRIVATE_KEY (and optional AGENT_SIGNER) to deploy MeridianTradingVault.')
    console.error(`Target: ${net.name} (chainId=${net.chainId}, rpc=${net.rpc})`)
    process.exit(1)
  }

  const provider = new ethers.JsonRpcProvider(net.rpc, net.chainId)
  const deployer = new ethers.Wallet(pk, provider)
  const agentSigner = process.env.AGENT_SIGNER || deployer.address
  const bal = await provider.getBalance(deployer.address)
  console.log(`Deployer: ${deployer.address} | Balance: ${ethers.formatEther(bal)} HSK on ${net.name}`)
  if (bal === 0n) {
    throw new Error(`Zero HSK gas balance on ${net.name}. Fund via https://faucet.hsk.xyz/ (testnet) or bridge HSK (mainnet).`)
  }

  const artifact = JSON.parse(readFileSync(join(ROOT, 'artifacts/MeridianTradingVault.json'), 'utf8'))
  const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, deployer)
  const policy = {
    maxTradeBps: 1500,
    maxSlippageBps: 100,
    maxDailyLossBps: 300,
    stopLossBps: 250,
    cooldownSeconds: 30,
    maxDailyTrades: 40,
    paused: false,
  }
  const vault = await factory.deploy(agentSigner, policy)
  console.log('Deployment tx:', vault.deploymentTransaction().hash)
  await vault.waitForDeployment()
  const addr = await vault.getAddress()
  console.log(`MeridianTradingVault deployed at: ${addr}`)
  console.log(`Explorer: ${net.explorer}/address/${addr}`)

  // Allowlist verified router and tokens
  await (await vault.setAllowlistedRouter(net.router, true)).wait()
  for (const [sym, tokenAddr] of Object.entries(net.tokens)) {
    await (await vault.setAllowlistedToken(tokenAddr, true)).wait()
    console.log(`Allowlisted ${sym}: ${tokenAddr}`)
  }

  const receipt = {
    network: net.name,
    chainId: net.chainId,
    vaultAddress: addr,
    agentSigner,
    router: net.router,
    tokens: net.tokens,
    deployedAt: new Date().toISOString(),
    txHash: vault.deploymentTransaction().hash,
    explorerUrl: `${net.explorer}/address/${addr}`,
  }
  writeFileSync(join(ROOT, `deployment.${netKey}.json`), JSON.stringify(receipt, null, 2) + '\n')
}

main().catch(e => {
  console.error(e.message)
  process.exit(1)
})
