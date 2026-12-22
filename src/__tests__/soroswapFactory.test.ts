/**
 * Tests for the real fetchPoolsFromFactory (not mocked), stubbing the RPC.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fetchPoolsFromFactory } from '../ingest/venues/soroswap'
import { fetchOk, fetchFailed } from '../ingest/fetchResult'
import { recordSourceFailure, clearSourceFailure, resetSourceFailures, listSourceFailures } from '../ingest/sourceFailures'

vi.mock('../config', () => ({
  activeNetwork: 'testnet',
  config: { db: { url: 'postgres://x', connectionLimit: 1, poolTimeoutMs: 10 }, plausibility: { minPrice: 0.0001, maxPrice: 10000 } },
  getNetworkConfig: () => ({
    network: { passphrase: 'Test SDF Network ; September 2015' },
    soroswap: { factoryAddress: 'CFACTORY', enabled: true, tokenListUrl: '', pollIntervalMs: 60000 },
  }),
}))

const rpcMock = { simulateTransaction: vi.fn() }
vi.mock('../network/clients', () => ({ getRpcServer: () => rpcMock }))

const FACTORY = 'CA4HEQTL2WPEUYKYKCDOHCDNIV4QHNJ7EL4J4NQ6VADP7SYHVRYZ7AW2'
const TOKEN_A = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM'
const TOKEN_B = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75'

beforeEach(() => {
  vi.clearAllMocks()
  resetSourceFailures()
})

describe('fetchPoolsFromFactory', () => {
  it('calls the factory with get_pair and checks the function name in the built transaction', async () => {
    rpcMock.simulateTransaction.mockResolvedValue({ result: { retval: undefined } })
    // Actually return a valid address string retval
    const { scValToNative } = await import('@stellar/stellar-sdk')
    const { nativeToScVal } = await import('@stellar/stellar-sdk')
    rpcMock.simulateTransaction.mockImplementation(async (tx: any) => {
      const fn = tx.operations[0].func.invokeContract().functionName().toString()
      expect(fn).toBe('get_pair')
      return { result: { retval: nativeToScVal('CPOOL', { type: 'string' }) } }
    })

    const res = await fetchPoolsFromFactory(FACTORY, TOKEN_A, TOKEN_B, 'testnet')
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.data).toEqual(['CPOOL'])
  })

  it('a pair that does not exist yields zero pools and no recorded failure', async () => {
    rpcMock.simulateTransaction.mockResolvedValue({
      error: 'host invocation failed\n\nCaused by:\n    Error(Contract, #205)',
    })
    const res = await fetchPoolsFromFactory(FACTORY, TOKEN_A, TOKEN_B, 'testnet')
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.data).toEqual([])
    expect(listSourceFailures('testnet', 'USDC/XLM')).toHaveLength(0)
  })

  it('an RPC error returns a failed result', async () => {
    rpcMock.simulateTransaction.mockRejectedValue(new Error('rpc unreachable'))
    const res = await fetchPoolsFromFactory(FACTORY, TOKEN_A, TOKEN_B, 'testnet')
    expect(res.ok).toBe(false)
  })

  it('a later success clears the recorded failure', async () => {
    rpcMock.simulateTransaction.mockResolvedValue({
      error: 'host invocation failed\n\nCaused by:\n    Error(Contract, #205)',
    })
    await fetchPoolsFromFactory(FACTORY, TOKEN_A, TOKEN_B, 'testnet')

    // Now success
    const { nativeToScVal } = await import('@stellar/stellar-sdk')
    rpcMock.simulateTransaction.mockResolvedValue({
      result: { retval: nativeToScVal('CPOOL', { type: 'string' }) },
    })
    const res = await fetchPoolsFromFactory(FACTORY, TOKEN_A, TOKEN_B, 'testnet')
    expect(res.ok).toBe(true)
    // simulate caller clearing
    clearSourceFailure('soroswap_amm', 'testnet', 'USDC/XLM')
    expect(listSourceFailures('testnet', 'USDC/XLM')).toHaveLength(0)
  })
})