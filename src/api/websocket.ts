import type { FastifyInstance, FastifyRequest } from 'fastify'
import websocket from '@fastify/websocket'
import { config, type NetworkName } from '../config'
import { X402_NETWORK_LABEL, paymentAddressFor, getX402ResourceServer } from '../x402/network'
import { resolveNetworkName } from '../middleware/network'
import { fanOutManager } from '../ws/fanout'
import { v4 as uuid } from 'uuid'
import { createInternalErrorBody, getCorrelationId, type ErrorCode } from '../errors'

const FACILITATOR_URL = process.env.X402_FACILITATOR_URL ?? 'https://x402.org/facilitator'

/**
 * The refusal contract for `/ws` (issue #659).
 *
 * Every refused connection gets exactly one error frame and then a close:
 *
 * ```json
 * { "type": "error", "code": "<code>", "status": <http status>, "message": "<text>" }
 * ```
 *
 * `code` is a member of `ERROR_CODES` (`src/errors.ts`) — the same set
 * the HTTP API emits — so a client branches on one vocabulary across both
 * transports. `status` is the HTTP status the equivalent HTTP refusal would
 * carry. Two frames carry one extra field, and no others do:
 * `payment_required` adds `requirements` (what to pay), and `internal_error`
 * adds `correlationId` with the generic internal-error message only — the
 * underlying error is logged server-side, never sent.
 *
 * | code               | status | close code |
 * | ------------------ | ------ | ---------- |
 * | `bad_network`      | 400    | 4001       |
 * | `unsupported`      | 402    | 4002       |
 * | `payment_required` | 402    | 4003       |
 * | `payment_invalid`  | 402    | 4004       |
 * | `internal_error`   | 500    | 4005       |
 *
 * The close codes are in RFC 6455 §7.4.2's private-use range (4000–4999),
 * one per refusal, so a client that only sees the close can still tell the
 * refusals apart — a bare `socket.close()` reports 1005 ("no status code"),
 * which says nothing. They are distinct from the closes a live stream can
 * end with: 1013 for a slow consumer (`src/ws/fanout.ts`) and 1001 for
 * server shutdown. The close reason is the error `code` itself: short,
 * stable, and well under RFC 6455's 123-byte reason limit.
 */
type WsRefusalCode = Extract<
  ErrorCode,
  'bad_network' | 'unsupported' | 'payment_required' | 'payment_invalid' | 'internal_error'
>

export const WS_REFUSAL_CLOSE_CODES: Record<WsRefusalCode, number> = {
  bad_network: 4001,
  unsupported: 4002,
  payment_required: 4003,
  payment_invalid: 4004,
  internal_error: 4005,
}

/** Sends the one error frame for a refusal, then closes with its code. */
function refuse(
  socket: any,
  code: WsRefusalCode,
  status: number,
  message: string,
  extra: Record<string, unknown> = {},
) {
  socket.send(JSON.stringify({ type: 'error', code, status, message, ...extra }))
  socket.close(WS_REFUSAL_CLOSE_CODES[code], code)
}

export async function registerWebSocket(app: FastifyInstance) {
  await app.register(websocket)

  // @fastify/websocket v11: handler receives (socket, req) directly — no connection wrapper
  app.get('/ws', { websocket: true, config: { public: true } }, (socket: any, req: FastifyRequest) => {
    app.log.info('[ws] New connection attempt')

    const rawNetwork = (req.query as any)?.network ?? (req.headers['x-network'] as string | undefined)
    const resolved = resolveNetworkName(rawNetwork)
    if (!resolved.ok) {
      refuse(socket, 'bad_network', 400, resolved.error)
      return
    }
    const network: NetworkName = resolved.network

    const paymentAddress = paymentAddressFor(network)
    const paymentHeader = (req.headers['x-payment'] as string) || (req.query as any).payment

    const requirements = {
      scheme: 'exact' as const,
      price: '$0.50',
      network: X402_NETWORK_LABEL[network],
      payTo: paymentAddress!,
    }

    if (!paymentAddress && paymentAddressFor(network === 'testnet' ? 'mainnet' : 'testnet')) {
      // x402 is configured, just not for this network — the same refusal the
      // HTTP gate sends (`src/middleware/x402.ts`). When no network has a
      // payment address, x402 is disabled entirely and the stream is free,
      // matching the HTTP gate not being registered at all.
      refuse(socket, 'unsupported', 402, `x402 payments are not configured for network "${network}"`)
      return
    }

    if (!paymentAddress) {
      app.log.warn('[ws] x402 disabled (no payment address configured for this network)')
    } else if (!paymentHeader) {
      refuse(socket, 'payment_required', 402, 'Payment required for real-time streaming', { requirements })
      return
    } else {
      getX402ResourceServer(network, FACILITATOR_URL)
        .then(resourceServer => verifyPayment(paymentHeader, requirements, resourceServer))
        .then(isValid => {
          if (!isValid) {
            refuse(socket, 'payment_invalid', 402, 'Invalid payment')
          } else {
            setupStream(socket, req, network)
          }
        })
        .catch(err => {
          const correlationId = getCorrelationId(req)
          const log = req?.log ?? app?.log
          if (log && typeof log.error === 'function') {
            log.error({ err, correlationId }, 'WebSocket internal error')
          }
          const body = createInternalErrorBody(correlationId)
          refuse(socket, body.code, 500, body.message, { correlationId: body.correlationId })
        })
      return
    }

    setupStream(socket, req, network)
  })

  function setupStream(socket: any, req: FastifyRequest, network: NetworkName) {
    app.log.info({ network }, '[ws] Connection authorized')
    socket.send(JSON.stringify({ type: 'status', message: 'Streaming active', network }))

    // Register with fan-out manager for backpressure-aware broadcasting
    const clientId = uuid()
    const unsubscribe = fanOutManager.register('*', {
      id: clientId,
      send: (data: string, cb?: (err?: Error | null) => void) => {
        if (socket.readyState !== 1) { // OPEN
          // Tell the fan-out rather than silently swallowing it: a socket that
          // cannot be written to is a client that must be unregistered, not one
          // whose messages quietly stop being counted.
          cb?.(new Error(`socket not open (readyState ${socket.readyState})`))
          return
        }
        // The callback fires once the frame has actually been written, which is
        // what FanOutManager counts as "sent" — see src/ws/fanout.ts.
        socket.send(data, (err?: Error) => cb?.(err))
      },
      close: (code?: number, reason?: string) => {
        socket.close(code, reason)
      },
      // Bytes queued for this socket and not yet written to the peer. This is
      // the only backpressure signal available, and every threshold in
      // FanOutManager is measured against it.
      bufferedAmount: () => socket.bufferedAmount,
    }, network)

    // Heartbeat ping/pong handling
    const pingIntervalMs = config.ws.pingIntervalMs
    const maxMissedPings = config.ws.maxMissedPings
    let missedPings = 0

    const heartbeatInterval = setInterval(() => {
      missedPings++
      if (missedPings > maxMissedPings) {
        app.log.warn(`[ws] Client ${clientId} missed ${missedPings - 1} consecutive ping(s) (threshold: ${maxMissedPings}), closing dead connection`)
        clearInterval(heartbeatInterval)
        unsubscribe()
        if (typeof socket.terminate === 'function') {
          socket.terminate()
        } else {
          // 1008 (policy violation): the peer stopped answering pings.
          socket.close(1008, 'missed pings')
        }
        return
      }

      if (socket.readyState === 1) { // OPEN
        if (typeof socket.ping === 'function') {
          socket.ping()
        }
      }
    }, pingIntervalMs)

    socket.on('pong', () => {
      missedPings = 0
    })

    socket.on('close', () => {
      app.log.info('[ws] Connection closed')
      clearInterval(heartbeatInterval)
      unsubscribe()
    })
  }
}

async function verifyPayment(paymentHeader: string, requirements: any, resourceServer: any): Promise<boolean> {
  try {
    let payload: unknown
    try {
      payload = JSON.parse(Buffer.from(paymentHeader, 'base64').toString())
    } catch {
      payload = JSON.parse(paymentHeader)
    }

    const result = await resourceServer.verify(payload, requirements)
    if (result.isValid) {
      resourceServer.settle(payload, requirements).catch(() => {})
      return true
    }
    return false
  } catch {
    return false
  }
}