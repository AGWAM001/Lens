/**
 * Reflector oracle adapter (#639).
 *
 * Pins the SEP-40 wire contract: `lastprice` takes an `Asset` enum (not a bare
 * symbol), the price is scaled by the `decimals()` the contract reports, and
 * `decimals()` is read once per network. A failed `decimals()` read is a
 * recorded failure, never a silent default.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Networks, StrKey, nativeToScVal, xdr } from '@stellar/stellar-sdk'
import { assetFromScVal, assetToScVal, toSep40Asset } from '../publish/sep40'

const TESTNET_USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5'
const TESTNET_CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 7))
const MAINNET_CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 8))

const mocks = vi.hoisted(() => ({
  simulateTransaction: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() },
  byNetwork: {} as Record<string, any>,
}))

vi.mock('../logger', () => ({
  createLogger: () => mocks.logger,
  logger: mocks.logger,
}))
vi.mock('../network/clients', () => ({
  getRpcServer: () => ({ simulateTransaction: mocks.simulateTransaction }),
}))
vi.mock('../config', () => ({
  activeNetwork: 'testnet',
  getNetworkConfig: (network: string) => mocks.byNetwork[network],
}))

import { fetchReflectorPrice, _resetReflectorFeedCache } from '../ingest/oracles/reflector'
import { getFailedSources, resetSourceFailures } from '../ingest/sourceFailures'

const TESTNET_DECIMALS = 6
const MAINNET_DECIMALS = 8
const TESTNET_BASE = assetToScVal({ kind: 'other', symbol: 'USD' })
// The mainnet USDC Stellar Asset Contract id, copied whole from the repo.
const MAINNET_USDC_SAC = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75'
const MAINNET_BASE = assetToScVal({ kind: 'stellar', contractId: MAINNET_USDC_SAC })

function configureNetwork(network: 'testnet' | 'mainnet', decimals: number, base: xdr.ScVal) {
  mocks.byNetwork[network] = {
    oracle: {
      enabled: true,
      reflectorContractId: network === 'testnet' ? TESTNET_CONTRACT : MAINNET_CONTRACT,
    },
    network: { passphrase: network === 'testnet' ? Networks.TESTNET : Networks.PUBLIC },
    pairs: [
      {
        pairKey: `USDC:${TESTNET_USDC_ISSUER}/XLM`,
        assetA: { code: 'USDC', issuer: TESTNET_USDC_ISSUER },
        assetB: { code: 'XLM', issuer: null },
      },
    ],
    __decimals: decimals,
    __base: base,
  }
}

function operationOf(tx: any) {
  const env = xdr.TransactionEnvelope.fromXDR(tx.toXDR(), 'base64')
  const rawTx = env.switch() === xdr.EnvelopeType.envelopeTypeTx() ? env.v1().tx() : null
  const op = rawTx?.operations()[0]
  const invoke = op?.body().invokeHostFunctionOp().hostFunction().invokeContract()
  if (!invoke) throw new Error('transaction has no invokeContract operation')
  return {
    name: invoke.functionName().toString(),
    args: invoke.args(),
  }
}

/** Stub RPC simulation: `decimals`, `base`, and `lastprice` per network. */
function stubRpc(options: { decimals?: Record<string, number>; base?: Record<string, xdr.ScVal>; price?: Record<string, bigint> } = {}) {
  const decimals = options.decimals ?? {
    testnet: mocks.byNetwork.testnet.__decimals,
    mainnet: mocks.byNetwork.mainnet.__decimals,
  }
  const base = options.base ?? {
    testnet: mocks.byNetwork.testnet.__base,
    mainnet: mocks.byNetwork.mainnet.__base,
  }
  const price = options.price ?? { testnet: 1_234_567n, mainnet: 123_456_789n }
  const calls: Array<{ name: string; network: string }> = []

  mocks.simulateTransaction.mockImplementation(async (tx: any) => {
    const { name } = operationOf(tx)
    const network = tx.networkPassphrase === Networks.PUBLIC ? 'mainnet' : 'testnet'
    calls.push({ name, network })
    // `isSimulationSuccess` checks for `transactionData`, which every real
    // successful simulation response carries.
    const ok = (retval: xdr.ScVal) => ({ transactionData: '', result: { retval } })
    if (name === 'decimals') return ok(xdr.ScVal.scvU32(decimals[network]))
    if (name === 'base') return ok(base[network])
    if (name === 'lastprice') {
      return ok(nativeToScVal({ price: price[network], timestamp: 1_760_000_000n }))
    }
    throw new Error(`unexpected contract call ${name}`)
  })
  return calls
}

beforeEach(() => {
  vi.clearAllMocks()
  resetSourceFailures()
  _resetReflectorFeedCache()
  configureNetwork('testnet', TESTNET_DECIMALS, TESTNET_BASE)
  configureNetwork('mainnet', MAINNET_DECIMALS, MAINNET_BASE)
})

describe('Reflector SEP-40 encoding (#639)', () => {
  it('builds lastprice with a SEP-40 Asset value, not a bare symbol', async () => {
    stubRpc()
    const result = await fetchReflectorPrice('XLM', 'testnet')
    expect(result.ok).toBe(true)

    const lastCall = mocks.simulateTransaction.mock.calls
      .map((call: any[]) => operationOf(call[0]))
      .find(op => op.name === 'lastprice')
    expect(lastCall).toBeDefined()
    expect(lastCall!.args).toHaveLength(1)
    expect(assetFromScVal(lastCall!.args[0])).toEqual({ kind: 'other', symbol: 'XLM' })
  })

  it('sends Stellar(contract id) on a Stellar-asset feed', async () => {
    const expected = toSep40Asset({ code: 'USDC', issuer: TESTNET_USDC_ISSUER }, 'mainnet')
    stubRpc({ base: { testnet: TESTNET_BASE, mainnet: MAINNET_BASE } })

    await fetchReflectorPrice('USDC', 'mainnet')

    const lastCall = mocks.simulateTransaction.mock.calls
      .map((call: any[]) => operationOf(call[0]))
      .find(op => op.name === 'lastprice')
    expect(lastCall).toBeDefined()
    expect(assetFromScVal(lastCall!.args[0])).toEqual(expected)
    expect(expected.kind).toBe('stellar')
  })

  it('scales with the decimals() value, proven with two different values', async () => {
    stubRpc()
    const testnet = await fetchReflectorPrice('XLM', 'testnet')
    const mainnet = await fetchReflectorPrice('XLM', 'mainnet')

    expect(testnet.ok).toBe(true)
    expect(mainnet.ok).toBe(true)
    expect(testnet.ok ? testnet.data?.price : null).toBeCloseTo(1.234567, 12)
    expect(mainnet.ok ? mainnet.data?.price : null).toBeCloseTo(1.23456789, 12)
  })

  it('reads decimals() once per network, not once per price', async () => {
    const calls = stubRpc()
    await fetchReflectorPrice('XLM', 'testnet')
    await fetchReflectorPrice('USDC', 'testnet')
    await fetchReflectorPrice('XLM', 'mainnet')

    expect(calls.filter(c => c.name === 'decimals' && c.network === 'testnet')).toHaveLength(1)
    expect(calls.filter(c => c.name === 'decimals' && c.network === 'mainnet')).toHaveLength(1)
  })

  it('records a failed decimals() read instead of defaulting silently', async () => {
    mocks.simulateTransaction.mockResolvedValueOnce({ error: 'HostError: boom' })

    const result = await fetchReflectorPrice('XLM', 'testnet')

    expect(result.ok).toBe(false)
    expect(mocks.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ asset: 'XLM', network: 'testnet', err: expect.any(Error) }),
      'failed to read reflector price'
    )
  })

  it('records the failure for getCachedReflectorPrice too', async () => {
    mocks.simulateTransaction.mockResolvedValueOnce({ error: 'HostError: boom' })

    const { getCachedReflectorPrice } = await import('../ingest/oracles/reflector')
    const quote = await getCachedReflectorPrice('XLM', 'testnet')

    expect(quote).toBeNull()
    expect(getFailedSources('testnet', 'XLM')).toEqual(['reflector'])
  })
})
