import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import WebSocket from 'ws'

const SENSITIVE_ERROR_MESSAGE = 'connection error: postgres://user:supersecretpassword@localhost:5432/db'
const PAYMENT_ADDRESS = 'G_TEST_PAYMENT_ADDRESS'

const { mockGetX402ResourceServer, mockPaymentAddressFor } = vi.hoisted(() => ({
  mockGetX402ResourceServer: vi.fn(),
  mockPaymentAddressFor: vi.fn(),
}))

vi.mock('ioredis', () => {
  const mockRedis = {
    publish: vi.fn().mockResolvedValue(1),
    subscribe: vi.fn().mockResolvedValue(undefined),
    unsubscribe: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn(),
    on: vi.fn(),
    quit: vi.fn().mockResolvedValue(undefined),
  }
  return {
    default: vi.fn(() => mockRedis),
  }
})

vi.mock('../redis', () => ({
  redis: {
    publish: vi.fn().mockResolvedValue(1),
    on: vi.fn(),
  },
  getCachedSnapshot: vi.fn().mockResolvedValue(null),
  setCachedSnapshot: vi.fn(),
  getCachedPrice: vi.fn(),
}))

vi.mock('../x402/network', () => ({
  paymentAddressFor: mockPaymentAddressFor,
  getX402ResourceServer: mockGetX402ResourceServer,
  X402_NETWORK_LABEL: { testnet: 'stellar:testnet', mainnet: 'stellar:pubnet' },
}))

import { registerWebSocket } from '../api/websocket'
import { fanOutManager } from '../ws/fanout'

interface Refusal {
  raw: string
  frame: Record<string, unknown>
  closeCode: number
  closeReason: string
}

/**
 * Issue #659: every `/ws` refusal sends one error frame shaped
 * `{ type, code, status, message }` (plus `requirements` on
 * `payment_required`, `correlationId` on `internal_error`) and then closes
 * with a documented private-use code whose reason is the error code.
 * Harness copied from `internalErrorMasking.test.ts`.
 */
describe('WebSocket /ws refusal error frames and close codes (Issue #659)', () => {
  let wsServer: FastifyInstance
  let wsPort: number
  const errorLogSpy = vi.fn()

  beforeEach(async () => {
    vi.clearAllMocks()
    errorLogSpy.mockClear()

    await fanOutManager.initialize()
    wsServer = Fastify({ logger: false })
    wsServer.addHook('onRequest', async (req) => {
      req.log.error = errorLogSpy as any
    })
    await registerWebSocket(wsServer)
    await wsServer.listen({ port: 0, host: '127.0.0.1' })
    wsPort = (wsServer.server.address() as any).port
  })

  afterEach(async () => {
    await fanOutManager.destroy()
    if (wsServer) await wsServer.close()
  })

  function connectExpectingRefusal(path: string): Promise<Refusal> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${wsPort}${path}`)
      let raw: string | undefined
      ws.on('message', (data) => {
        raw = data.toString()
      })
      ws.on('error', reject)
      ws.on('close', (closeCode, reason) => {
        if (raw === undefined) {
          reject(new Error(`socket closed (${closeCode}) without an error frame`))
          return
        }
        const closeReason = reason.toString()
        // RFC 6455 caps a close reason at 123 bytes; `ws` throws past it.
        expect(Buffer.byteLength(closeReason)).toBeLessThan(123)
        resolve({ raw, frame: JSON.parse(raw), closeCode, closeReason })
      })
    })
  }

  it('bad_network: unknown network gets a 400 frame and close 4001', async () => {
    mockPaymentAddressFor.mockReturnValue(PAYMENT_ADDRESS)

    const { frame, closeCode, closeReason } = await connectExpectingRefusal('/ws?network=devnet')

    expect(frame).toEqual({
      type: 'error',
      code: 'bad_network',
      status: 400,
      message: 'Invalid network "devnet" — expected one of: testnet, mainnet',
    })
    expect(closeCode).toBe(4001)
    expect(closeReason).toBe('bad_network')
  })

  it('unsupported: x402 configured only for the other network gets a 402 frame and close 4002', async () => {
    mockPaymentAddressFor.mockImplementation((network: string) =>
      network === 'mainnet' ? PAYMENT_ADDRESS : undefined,
    )

    const { frame, closeCode, closeReason } = await connectExpectingRefusal('/ws?network=testnet')

    expect(frame).toEqual({
      type: 'error',
      code: 'unsupported',
      status: 402,
      message: 'x402 payments are not configured for network "testnet"',
    })
    expect(closeCode).toBe(4002)
    expect(closeReason).toBe('unsupported')
    expect(mockGetX402ResourceServer).not.toHaveBeenCalled()
  })

  it('payment_required: no payment header gets a 402 frame with requirements and close 4003', async () => {
    mockPaymentAddressFor.mockReturnValue(PAYMENT_ADDRESS)

    const { frame, closeCode, closeReason } = await connectExpectingRefusal('/ws?network=testnet')

    expect(frame).toEqual({
      type: 'error',
      code: 'payment_required',
      status: 402,
      message: 'Payment required for real-time streaming',
      requirements: {
        scheme: 'exact',
        price: '$0.50',
        network: 'stellar:testnet',
        payTo: PAYMENT_ADDRESS,
      },
    })
    expect(closeCode).toBe(4003)
    expect(closeReason).toBe('payment_required')
  })

  it('payment_invalid: a rejected payment gets a 402 frame and close 4004', async () => {
    mockPaymentAddressFor.mockReturnValue(PAYMENT_ADDRESS)
    mockGetX402ResourceServer.mockResolvedValue({
      verify: vi.fn().mockResolvedValue({ isValid: false }),
      settle: vi.fn().mockResolvedValue(undefined),
    })
    const payment = Buffer.from(JSON.stringify({ test: 'payment' })).toString('base64url')

    const { frame, closeCode, closeReason } = await connectExpectingRefusal(
      `/ws?network=testnet&payment=${payment}`,
    )

    expect(frame).toEqual({
      type: 'error',
      code: 'payment_invalid',
      status: 402,
      message: 'Invalid payment',
    })
    expect(closeCode).toBe(4004)
    expect(closeReason).toBe('payment_invalid')
  })

  it('internal_error: a verification fault gets a generic 500 frame with correlationId and close 4005', async () => {
    const wsError = new Error(SENSITIVE_ERROR_MESSAGE)
    mockPaymentAddressFor.mockReturnValue(PAYMENT_ADDRESS)
    mockGetX402ResourceServer.mockRejectedValue(wsError)

    const { raw, frame, closeCode, closeReason } = await connectExpectingRefusal(
      '/ws?network=testnet&payment=test_payment_header',
    )

    expect(Object.keys(frame).sort()).toEqual(['code', 'correlationId', 'message', 'status', 'type'])
    expect(frame.type).toBe('error')
    expect(frame.code).toBe('internal_error')
    expect(frame.status).toBe(500)
    expect(frame.message).toBe('An internal server error occurred.')
    expect(typeof frame.correlationId).toBe('string')
    expect((frame.correlationId as string).length).toBeGreaterThan(0)

    expect(raw).not.toContain('supersecretpassword')
    expect(raw).not.toContain('postgres://')
    expect(raw).not.toContain(SENSITIVE_ERROR_MESSAGE)
    expect(closeReason).not.toContain('supersecretpassword')

    expect(closeCode).toBe(4005)
    expect(closeReason).toBe('internal_error')

    expect(errorLogSpy).toHaveBeenCalled()
    expect(errorLogSpy.mock.calls[0][0]).toMatchObject({
      err: wsError,
      correlationId: frame.correlationId,
    })
  })

  it('unknown_pair: an unwatched pair on connect gets a 400 frame and close 4006', async () => {
    mockPaymentAddressFor.mockReturnValue(undefined)

    const { frame, closeCode, closeReason } = await connectExpectingRefusal('/ws?network=testnet&pairs=NOPE/NOPE')

    expect(frame).toEqual({
      type: 'error',
      code: 'unknown_pair',
      status: 400,
      message: 'Unknown pair "NOPE/NOPE" for network testnet',
    })
    expect(closeCode).toBe(4006)
    expect(closeReason).toBe('unknown_pair')
  })

  it('too_many_pairs: more than 32 pairs on connect gets a 400 frame and close 4007', async () => {
    mockPaymentAddressFor.mockReturnValue(undefined)
    const pairs = Array.from({ length: 33 }, (_, i) => `CODE${i}/XLM`).join(',')

    const { frame, closeCode, closeReason } = await connectExpectingRefusal(`/ws?network=testnet&pairs=${pairs}`)

    expect(frame).toEqual({
      type: 'error',
      code: 'too_many_pairs',
      status: 400,
      message: 'At most 32 pairs may be subscribed per connection',
    })
    expect(closeCode).toBe(4007)
    expect(closeReason).toBe('too_many_pairs')
  })

  it.each([
    ['unknown_pair', 'NOPE/NOPE', 4006],
    ['too_many_pairs', Array.from({ length: 33 }, (_, i) => `CODE${i}/XLM`).join(','), 4007],
  ])('%s is refused before a payment is checked or settled', async (code, pairs, expectedClose) => {
    mockPaymentAddressFor.mockReturnValue(PAYMENT_ADDRESS)
    const verify = vi.fn().mockResolvedValue({ isValid: true })
    const settle = vi.fn().mockResolvedValue(undefined)
    mockGetX402ResourceServer.mockResolvedValue({ verify, settle })
    const payment = Buffer.from(JSON.stringify({ test: 'payment' })).toString('base64url')

    const { frame, closeCode, closeReason } = await connectExpectingRefusal(
      `/ws?network=testnet&pairs=${pairs}&payment=${payment}`,
    )

    expect(frame.code).toBe(code)
    expect(frame.status).toBe(400)
    expect(closeCode).toBe(expectedClose)
    expect(closeReason).toBe(code)
    expect(mockGetX402ResourceServer).not.toHaveBeenCalled()
    expect(verify).not.toHaveBeenCalled()
    expect(settle).not.toHaveBeenCalled()
  })
})
