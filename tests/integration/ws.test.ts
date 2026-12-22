import { beforeAll, afterAll, describe, it, expect } from 'vitest'
import Fastify from 'fastify'
import WebSocket from 'ws'

import { registerWebSocket } from '../../src/api/websocket'
import { priceEmitter, PRICE_PUBLISHED, publishPriceUpdate } from '../../src/events'
import { fanOutManager, ws_clients_total } from '../../src/ws/fanout'
import { registerPair } from '../../src/pairsRegistry'
import { activeNetwork, config } from '../../src/config'

const WS_TEST_USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5'
const SUBSCRIBED_PAIR = {
  pairKey: `USDC:${WS_TEST_USDC_ISSUER}/XLM`,
  assetA: { code: 'XLM', issuer: null },
  assetB: { code: 'USDC', issuer: WS_TEST_USDC_ISSUER },
}
const OTHER_PAIR = {
  pairKey: 'AQUA/XLM',
  assetA: { code: 'XLM', issuer: null },
  assetB: { code: 'AQUA', issuer: null },
}

describe('WebSocket subscription full cycle', () => {
  let app: ReturnType<typeof Fastify>
  let port: number

  beforeAll(async () => {
    // Configure fast ping intervals for integration test
    ;(config.ws as any).pingIntervalMs = 50
    ;(config.ws as any).maxMissedPings = 2

    // Initialize the fan-out manager so it listens for price updates
    // and broadcasts to registered WebSocket clients
    await fanOutManager.initialize()

    // Register pairs the subscription tests can select on this network.
    registerPair(SUBSCRIBED_PAIR as any, activeNetwork)
    registerPair(OTHER_PAIR as any, activeNetwork)

    app = Fastify({ logger: false })
    await registerWebSocket(app)
    await app.listen({ port: 0, host: '127.0.0.1' })
    port = (app.server.address() as any).port
  })

  afterAll(async () => {
    await fanOutManager.destroy()
    if (app) await app.close()
  })

  it('connects → subscribes → receives updates → disconnects', async () => {
    const before = priceEmitter.listenerCount(PRICE_PUBLISHED)

    const messages: string[] = []
    const waiters: Array<(msg: string) => void> = []

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)

    // Attach message listener before awaiting open to avoid the race where the
    // server sends the status message synchronously on connect.
    ws.on('message', (data) => {
      const msg = data.toString()
      const waiter = waiters.shift()
      if (waiter) waiter(msg)
      else messages.push(msg)
    })

    const nextMessage = () =>
      new Promise<string>((resolve) => {
        const buffered = messages.shift()
        if (buffered !== undefined) resolve(buffered)
        else waiters.push(resolve)
      })

    // 1. Connect
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve())
      ws.on('error', reject)
    })

    // 2. Receive initial status (may already be buffered)
    const first = JSON.parse(await nextMessage())
    expect(first.type).toBe('status')
    expect(first.message).toBe('Streaming active')
    expect(first.network).toBe(activeNetwork)

    // 3. Fan-out manager should have registered a listener on the price emitter.
    //    The listener count should be >= 1 (the fan-out listener registered during initialize).
    expect(priceEmitter.listenerCount(PRICE_PUBLISHED)).toBeGreaterThanOrEqual(1)

    // 4. Publish the way an ingester does and verify the client receives it.
    const event = {
      pair: 'USDC/XLM',
      price: 1.2345,
      ts: new Date().toISOString(),
      network: activeNetwork,
    }
    publishPriceUpdate(event)

    const next = JSON.parse(await nextMessage())
    expect(next.type).toBe('price_update')
    expect(next.pair).toBe(event.pair)
    expect(next.network).toBe(event.network)
    expect(next.price).toBe(event.price)
    expect(next.previousPrice).toBeNull()
    expect(next.ts).toBe(event.ts)

    // 5. Verify client was registered in internal maps
    expect(fanOutManager.getClientCount()).toBe(1)
    expect(fanOutManager.getPairClientCount('*')).toBe(1)

    // 6. Disconnect and verify both internal maps are cleaned up
    ws.close()
    await new Promise<void>((resolve) => ws.on('close', () => resolve()))

    // Allow the server-side socket close event and unsubscribe to complete
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(fanOutManager.getClientCount()).toBe(0)
    expect(fanOutManager.getPairClientCount('*')).toBe(0)
  })

  it('delivers a price only to clients that asked for its network', async () => {
    async function connect(url: string) {
      const ws = new WebSocket(url)
      const messages: string[] = []
      const waiters: Array<(msg: string) => void> = []
      ws.on('message', (data) => {
        const msg = data.toString()
        const waiter = waiters.shift()
        if (waiter) waiter(msg)
        else messages.push(msg)
      })
      await new Promise<void>((resolve, reject) => {
        ws.on('open', () => resolve())
        ws.on('error', reject)
      })
      const nextMessage = () =>
        new Promise<string>((resolve) => {
          const buffered = messages.shift()
          if (buffered !== undefined) resolve(buffered)
          else waiters.push(resolve)
        })
      // Consume the status frame and return the client's cached status network.
      const status = JSON.parse(await nextMessage())
      return { ws, nextMessage, status }
    }

    const testnet = await connect(`ws://127.0.0.1:${port}/ws?network=testnet`)
    const mainnet = await connect(`ws://127.0.0.1:${port}/ws?network=mainnet`)

    expect(testnet.status.network).toBe('testnet')
    expect(mainnet.status.network).toBe('mainnet')

    // Same pair, two networks: each client must see exactly its own event.
    publishPriceUpdate({
      pair: 'USDC/XLM',
      price: 1.1111,
      ts: new Date().toISOString(),
      network: 'testnet',
    })
    publishPriceUpdate({
      pair: 'USDC/XLM',
      price: 2.2222,
      ts: new Date().toISOString(),
      network: 'mainnet',
    })

    const testnetMsg = JSON.parse(await testnet.nextMessage())
    const mainnetMsg = JSON.parse(await mainnet.nextMessage())

    expect(testnetMsg).toMatchObject({ type: 'price_update', pair: 'USDC/XLM', network: 'testnet', price: 1.1111 })
    expect(mainnetMsg).toMatchObject({ type: 'price_update', pair: 'USDC/XLM', network: 'mainnet', price: 2.2222 })

    testnet.ws.close()
    mainnet.ws.close()
    await Promise.all([
      new Promise<void>((resolve) => testnet.ws.on('close', () => resolve())),
      new Promise<void>((resolve) => mainnet.ws.on('close', () => resolve())),
    ])
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(fanOutManager.getClientCount()).toBe(0)
  })

  it('keeps normal client with slow but live connection connected', async () => {
    // Normal client responds to pings (standard ws client behavior)
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve())
      ws.on('error', reject)
    })

    // Expect client to stay connected across multiple ping intervals
    await new Promise((resolve) => setTimeout(resolve, 250))

    expect(ws.readyState).toBe(WebSocket.OPEN)
    expect(fanOutManager.getClientCount()).toBe(1)

    ws.close()
    await new Promise<void>((resolve) => ws.on('close', () => resolve()))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(fanOutManager.getClientCount()).toBe(0)
  })

  it('closes and unregisters a client that stops responding to pings', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => {
        // Prevent client from answering pings by suppressing pong replies
        ws.pong = () => {}
        if ((ws as any)._receiver) {
          ;(ws as any)._receiver.onPing = () => {}
        }
        resolve()
      })
      ws.on('error', reject)
    })

    // Wait for client to miss consecutive pings and get closed
    await new Promise<void>((resolve) => {
      ws.on('close', () => resolve())
    })

    await new Promise((resolve) => setTimeout(resolve, 50))

    // Assert that the unresponsive client was closed and both internal maps cleaned up
    expect(fanOutManager.getClientCount()).toBe(0)
    expect(fanOutManager.getPairClientCount('*')).toBe(0)
  })

  it('delivers only subscribed pairs while a wildcard client still receives everything (#658)', async () => {
    const subscribed = await connectPairClient(`ws://127.0.0.1:${port}/ws?pairs=${encodeURIComponent('USDC/XLM')}`)
    const wildcard = await connectPairClient(`ws://127.0.0.1:${port}/ws`)
    expect(JSON.parse(await subscribed.nextMessage()).type).toBe('status')
    expect(JSON.parse(await wildcard.nextMessage()).type).toBe('status')

    publishPriceUpdate({
      pair: SUBSCRIBED_PAIR.pairKey,
      price: 1.5,
      ts: new Date().toISOString(),
      network: activeNetwork,
    })
    expect(JSON.parse(await subscribed.nextMessage()).pair).toBe(SUBSCRIBED_PAIR.pairKey)
    expect(JSON.parse(await wildcard.nextMessage()).pair).toBe(SUBSCRIBED_PAIR.pairKey)

    publishPriceUpdate({
      pair: OTHER_PAIR.pairKey,
      price: 2.5,
      ts: new Date().toISOString(),
      network: activeNetwork,
    })
    expect(JSON.parse(await wildcard.nextMessage()).pair).toBe(OTHER_PAIR.pairKey)
    await subscribed.expectNoMessage(400)

    await subscribed.close()
    await wildcard.close()
    expect(fanOutManager.getClientCount()).toBe(0)
  })

  it('changes pairs after connect with subscribe and unsubscribe messages (#658)', async () => {
    const client = await connectPairClient(`ws://127.0.0.1:${port}/ws?pairs=${encodeURIComponent('USDC/XLM')}`)
    expect(JSON.parse(await client.nextMessage()).type).toBe('status')

    client.ws.send(JSON.stringify({ type: 'subscribe', pairs: [OTHER_PAIR.pairKey] }))
    const added = JSON.parse(await client.nextMessage())
    expect(added.type).toBe('subscribed')
    expect(added.pairs).toEqual(expect.arrayContaining([SUBSCRIBED_PAIR.pairKey, OTHER_PAIR.pairKey]))
    expect(added.pairs).toHaveLength(2)

    publishPriceUpdate({
      pair: OTHER_PAIR.pairKey,
      price: 2.5,
      ts: new Date().toISOString(),
      network: activeNetwork,
    })
    expect(JSON.parse(await client.nextMessage()).pair).toBe(OTHER_PAIR.pairKey)

    client.ws.send(JSON.stringify({ type: 'unsubscribe', pairs: [OTHER_PAIR.pairKey] }))
    const removed = JSON.parse(await client.nextMessage())
    expect(removed.type).toBe('subscribed')
    expect(removed.pairs).toEqual([SUBSCRIBED_PAIR.pairKey])

    publishPriceUpdate({
      pair: OTHER_PAIR.pairKey,
      price: 3.5,
      ts: new Date().toISOString(),
      network: activeNetwork,
    })
    await client.expectNoMessage(400)

    await client.close()
    expect(fanOutManager.getClientCount()).toBe(0)
  })

  it('answers an unknown pair, a non-JSON message and over-limit requests with error frames (#658)', async () => {
    const client = await connectPairClient(`ws://127.0.0.1:${port}/ws`)
    expect(JSON.parse(await client.nextMessage()).type).toBe('status')

    client.ws.send('not json')
    const nonJson = JSON.parse(await client.nextMessage())
    expect(nonJson.type).toBe('error')
    expect(nonJson.code).toBe('invalid_json')
    expect(client.ws.readyState).toBe(WebSocket.OPEN)

    client.ws.send(JSON.stringify({ type: 'subscribe', pairs: ['NOPE/NOPE'] }))
    const unknown = JSON.parse(await client.nextMessage())
    expect(unknown.type).toBe('error')
    expect(unknown.code).toBe('unknown_pair')
    expect(unknown.message).toContain('NOPE/NOPE')
    expect(client.ws.readyState).toBe(WebSocket.OPEN)

    const tooMany = Array.from({ length: 33 }, (_, i) => `TOKEN${i}/XLM`)
    client.ws.send(JSON.stringify({ type: 'subscribe', pairs: tooMany }))
    const overPairs = JSON.parse(await client.nextMessage())
    expect(overPairs.type).toBe('error')
    expect(overPairs.code).toBe('too_many_pairs')

    client.ws.send('x'.repeat(5000))
    const tooLarge = JSON.parse(await client.nextMessage())
    expect(tooLarge.type).toBe('error')
    expect(tooLarge.code).toBe('message_too_large')
    expect(client.ws.readyState).toBe(WebSocket.OPEN)

    // The socket is still usable after the rejected messages.
    client.ws.send(JSON.stringify({ type: 'subscribe', pairs: ['USDC/XLM'] }))
    const accepted = JSON.parse(await client.nextMessage())
    expect(accepted.type).toBe('subscribed')
    expect(accepted.pairs).toEqual([SUBSCRIBED_PAIR.pairKey])

    await client.close()
    expect(fanOutManager.getClientCount()).toBe(0)
  })

  it('leaves no pairClients entry and returns client gauges to zero for a multi-pair client (#658)', async () => {
    const client = await connectPairClient(
      `ws://127.0.0.1:${port}/ws?pairs=${encodeURIComponent('USDC/XLM,AQUA/XLM')}`
    )
    expect(JSON.parse(await client.nextMessage()).type).toBe('status')
    expect(fanOutManager.getPairClientCount(SUBSCRIBED_PAIR.pairKey)).toBe(1)
    expect(fanOutManager.getPairClientCount(OTHER_PAIR.pairKey)).toBe(1)

    await client.close()

    expect(fanOutManager.getPairClientCount(SUBSCRIBED_PAIR.pairKey)).toBe(0)
    expect(fanOutManager.getPairClientCount(OTHER_PAIR.pairKey)).toBe(0)
    expect(fanOutManager.getClientCount()).toBe(0)
    const metric = await ws_clients_total.get()
    expect(metric.values.reduce((sum, v) => sum + v.value, 0)).toBe(0)
  })
})

async function connectPairClient(url: string) {
  const ws = new WebSocket(url)
  const messages: string[] = []
  const waiters: Array<(msg: string) => void> = []
  ws.on('message', (data) => {
    const msg = data.toString()
    const waiter = waiters.shift()
    if (waiter) waiter(msg)
    else messages.push(msg)
  })
  const opened = new Promise<void>((resolve, reject) => {
    ws.on('open', () => resolve())
    ws.on('error', reject)
  })
  await opened

  const nextMessage = (timeoutMs = 1500) =>
    new Promise<string>((resolve, reject) => {
      const buffered = messages.shift()
      if (buffered !== undefined) {
        resolve(buffered)
        return
      }
      const onMessage = (msg: string) => {
        clearTimeout(timer)
        resolve(msg)
      }
      const timer = setTimeout(() => {
        const index = waiters.indexOf(onMessage)
        if (index >= 0) waiters.splice(index, 1)
        reject(new Error('timed out waiting for a websocket frame'))
      }, timeoutMs)
      waiters.push(onMessage)
    })

  const expectNoMessage = (timeoutMs = 400) =>
    new Promise<void>((resolve, reject) => {
      const buffered = messages.shift()
      if (buffered !== undefined) {
        reject(new Error(`unexpected websocket frame: ${buffered}`))
        return
      }
      const onMessage = (msg: string) => {
        clearTimeout(timer)
        reject(new Error(`unexpected websocket frame: ${msg}`))
      }
      const timer = setTimeout(() => {
        const index = waiters.indexOf(onMessage)
        if (index >= 0) waiters.splice(index, 1)
        resolve()
      }, timeoutMs)
      waiters.push(onMessage)
    })

  const close = async () => {
    ws.close()
    await new Promise<void>((resolve) => ws.on('close', () => resolve()))
    await new Promise((resolve) => setTimeout(resolve, 50))
  }

  return { ws, messages, nextMessage, expectNoMessage, close }
}