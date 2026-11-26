import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import solc from 'solc'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const ARTIFACTS = join(ROOT, 'artifacts')
mkdirSync(ARTIFACTS, { recursive: true })

const vaultSrc = readFileSync(join(ROOT, 'contracts/MeridianTradingVault.sol'), 'utf8')
const mockSrc = readFileSync(join(ROOT, 'contracts/MockHSKSwapRouter.sol'), 'utf8')

const input = {
  language: 'Solidity',
  sources: {
    'MeridianTradingVault.sol': { content: vaultSrc },
    'MockHSKSwapRouter.sol': { content: mockSrc },
  },
  settings: {
    optimizer: { enabled: true, runs: 200 },
    evmVersion: 'paris',
    outputSelection: {
      '*': {
        '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'],
      },
    },
  },
}

const output = JSON.parse(solc.compile(JSON.stringify(input)))
const errors = (output.errors || []).filter(e => e.severity === 'error')
if (errors.length) {
  for (const e of errors) console.error(e.formattedMessage)
  process.exit(1)
}
for (const w of (output.errors || []).filter(e => e.severity !== 'error')) {
  console.warn(w.formattedMessage)
}

const compiled = {}
for (const [file, contracts] of Object.entries(output.contracts)) {
  for (const [name, data] of Object.entries(contracts)) {
    const artifact = {
      contractName: name,
      sourceName: file,
      abi: data.abi,
      bytecode: '0x' + data.evm.bytecode.object,
      bytecodeBytes: data.evm.bytecode.object.length / 2,
    }
    compiled[name] = artifact
    writeFileSync(join(ARTIFACTS, `${name}.json`), JSON.stringify(artifact, null, 2) + '\n')
    console.log(`Compiled ${name} (${artifact.bytecodeBytes} bytes)`)
  }
}

// Export lightweight ABI bundle for browser terminal
writeFileSync(
  join(ROOT, 'docs/vault-abi.mjs'),
  `// Auto-generated from MeridianTradingVault.sol (solc 0.8.24)\nexport const MERIDIAN_VAULT_ABI = ${JSON.stringify(compiled.MeridianTradingVault.abi, null, 2)};\n`
)
console.log('Wrote artifacts/ and docs/vault-abi.mjs cleanly.')
