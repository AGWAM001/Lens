import { describe, it, expect } from 'vitest'
import Fastify from 'fastify'
import { registerNetworkSelector, resolveNetworkName } from '../../middleware/network'

describe('resolveNetworkName', () => {
  it('defaults to activeNetwork (testnet) when absent', () => {
    expect(resolveNetworkName(undefined)).toEqual({ ok: true, network: 'testnet' })
    expect(resolveNetworkName(null)).toEqual({ ok: true, network: 'testnet' })
    expect(resolveNetworkName('')).toEqual({ ok: true, network: 'testnet' })
  })

  it('accepts "testnet" and "mainnet", case-insensitively', () => {
    expect(resolveNetworkName('mainnet')).toEqual({ ok: true, network: 'mainnet' })
    expect(resolveNetworkName('MAINNET')).toEqual({ ok: true, network: 'mainnet' })
    expect(resolveNetworkName('  testnet  ')).toEqual({ ok: true, network: 'testnet' })
  })

  it('rejects an unrecognised value', () => {
    const result = resolveNetworkName('pubnet')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toMatch(/Invalid network "pubnet"/)
  })
})

async function buildApp() {
  const app = Fastify({ logger: false })
  await app.register(registerNetworkSelector)
  app.get('/echo', async (req) => ({ network: req.network }))
  await app.ready()
  return app
}

describe('registerNetworkSelector', () => {
  it('defaults req.network to testnet when no network is specified', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/echo' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ network: 'testnet' })
  })

  it('resolves req.network from the ?network= query param', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/echo?network=mainnet' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ network: 'mainnet' })
  })

  it('resolves req.network from the x-network header', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/echo', headers: { 'x-network': 'mainnet' } })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ network: 'mainnet' })
  })

  it('rejects an invalid network with 400', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/echo?network=pubnet' })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toHaveProperty('error')
  })
})

/**
 * #896: `network` sent twice arrives as a list. A list used to be skipped, so
 * the request was answered from the default network with a 200.
 */
describe('a network query parameter sent more than once', () => {
  const REPEATED = 'The network query parameter was sent more than once — send it exactly once'

  async function get(url: string, headers?: Record<string, string>) {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url, headers })
    await app.close()
    return res
  }

  it.each([
    ['the same value twice', '/echo?network=mainnet&network=mainnet'],
    ['two different values', '/echo?network=mainnet&network=testnet'],
    ['the default network twice', '/echo?network=testnet&network=testnet'],
    ['three times', '/echo?network=mainnet&network=mainnet&network=mainnet'],
    ['once valid and once not', '/echo?network=mainnet&network=pubnet'],
    ['once with a value and once empty', '/echo?network=mainnet&network='],
    ['with another parameter between them', '/echo?network=mainnet&limit=5&network=mainnet'],
  ])('is refused with 400 bad_network: %s', async (_name, url) => {
    const res = await get(url)

    expect(res.statusCode).toBe(400)
    expect(res.json().code).toBe('bad_network')
    expect(res.json().error).toBe(REPEATED)
  })

  it('is refused even when a valid x-network header is sent', async () => {
    const res = await get('/echo?network=mainnet&network=mainnet', { 'x-network': 'mainnet' })

    expect(res.statusCode).toBe(400)
    expect(res.json().code).toBe('bad_network')
    expect(res.json().error).toBe(REPEATED)
  })

  it('does not reach the route', async () => {
    const app = Fastify({ logger: false })
    await app.register(registerNetworkSelector)
    let reached = false
    app.get('/echo', async (req) => {
      reached = true
      return { network: req.network }
    })
    await app.ready()

    const res = await app.inject({ method: 'GET', url: '/echo?network=mainnet&network=mainnet' })
    await app.close()

    expect(res.statusCode).toBe(400)
    expect(reached).toBe(false)
  })

  it('says something different from the message for a wrong value', async () => {
    const wrong = await get('/echo?network=pubnet')

    expect(wrong.statusCode).toBe(400)
    expect(wrong.json().code).toBe('bad_network')
    expect(wrong.json().error).toMatch(/Invalid network "pubnet"/)
    expect(wrong.json().error).not.toBe(REPEATED)
  })
})

describe('the rest of the network rules are unchanged', () => {
  async function echo(url: string, headers?: Record<string, string>) {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url, headers })
    await app.close()
    return res
  }

  it('lets the query win over the x-network header', async () => {
    const res = await echo('/echo?network=mainnet', { 'x-network': 'testnet' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ network: 'mainnet' })
  })

  it('reads an empty value as the default network', async () => {
    const res = await echo('/echo?network=')
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ network: 'testnet' })
  })

  it('does not care about upper or lower case', async () => {
    const res = await echo('/echo?network=MainNet')
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ network: 'mainnet' })
  })

  it('accepts network once beside other repeated parameters', async () => {
    const res = await echo('/echo?network=mainnet&tag=a&tag=b')
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ network: 'mainnet' })
  })
})
