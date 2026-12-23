import type { FastifyInstance, FastifyRequest } from 'fastify'
import websocket from '@fastify/websocket'
import { config, type NetworkName } from '../config'
import { X402_NETWORK_LABEL, paymentAddressFor, getX402ResourceServer } from '../x402/network'
import { resolveNetworkName } from '../middleware/network'
import { fanOutManager } from '../ws/fanout'
import { getActivePairs } from '../pairsRegistry'
import { v4 as uuid } from 'uuid'
import { createInternalErrorBody, getCorrelationId, type ErrorCode } from '../errors'
import { getEnvironment } from '../environment'

const FACILITATOR_URL = getEnvironment().X402_FACILITATOR_URL ?? 'https://x402.org/facilitator'

/** Per-connection limits so a client cannot grow server memory. */
const MAX_PAIRS_PER_CONNECTION = 32
const MAX_MESSAGE_BYTES = 4096

function normaliseCodePair(value: string): string | null {
  const parts = value.split('/')
  if (parts.length !== 2) return null
  const a = parts[0].trim().toUpperCase()
  const b = parts[1].trim().toUpperCase()
  if (!a || !b) return null
  return [a, b].sort().join('/')
}

/**
 * Resolve a requested pair against the pairs this network watches.
 *
 * Accepts the full pair key (`USDC:ISSUER/XLM`) or the short code form
 * (`USDC/XLM`) when exactly one watched pair has those codes. Returns the
 * canonical key the fan-out manager routes events with.
 */
function resolveWatchedPair(requested: string, network: NetworkName): string | null {
  const trimmed = requested.trim()
  if (!trimmed) return null
  const watched = getActivePairs(network)
  const upper = trimmed.toUpperCase()
  const exact = watched.find(p => p.pairKey === trimmed || p.pairKey.toUpperCase() === upper)
  if (exact) return exact.pairKey

  const codePair = normaliseCodePair(upper)
  if (!codePair) return null
  const matches = watched.filter(p =>
    [p.assetA.code.toUpperCase(), p.assetB.code.toUpperCase()].sort().join('/') === codePair
  )
  return matches.length === 1 ? matches[0].pairKey : null
}

function parseQueryPairs(raw: unknown): string[] {
  const values = Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw]
  const pairs: string[] = []
  for (const value of values) {
    if (typeof value !== 'string') continue
    for (const part of value.split(',')) {
      const trimmed = part.trim()
      if (trimmed.length > 0 && !pairs.includes(trimmed)) pairs.push(trimmed)
    }
  }
  return pairs
}

/**
 * The pairs a connection asks for in its `pairs` parameter, as the keys the
 * fan-out manager routes events with. Without the parameter it gets every pair.
 */
function selectPairs(
  raw: unknown,
  network: NetworkName,
): { ok: true; pairs: string[] } | { ok: false; code: 'too_many_pairs' | 'unknown_pair'; message: string } {
  const requested = parseQueryPairs(raw)
  if (requested.length === 0) return { ok: true, pairs: ['*'] }
  if (requested.length > MAX_PAIRS_PER_CONNECTION) {
    return {
      ok: false,
      code: 'too_many_pairs',
      message: `At most ${MAX_PAIRS_PER_CONNECTION} pairs may be subscribed per connection`,
    }
  }
  const pairs: string[] = []
  for (const rawPair of requested) {
    const pair = resolveWatchedPair(rawPair, network)
    if (!pair) {
      return { ok: false, code: 'unknown_pair', message: `Unknown pair "${rawPair}" for network ${network}` }
    }
    if (!pairs.includes(pair)) pairs.push(pair)
  }
  return { ok: true, pairs }
}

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
 * transports. The one exception is `too_many_pairs`, which only `/ws` sends.
 * `status` is the HTTP status the equivalent HTTP refusal would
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
 * | `unknown_pair`     | 400    | 4006       |
 * | `too_many_pairs`   | 400    | 4007       |
 *
 * The close codes are in RFC 6455 §7.4.2's private-use range (4000–4999),
 * one per refusal, so a client that only sees the close can still tell the
 * refusals apart — a bare `socket.close()` reports 1005 ("no status code"),
 * which says nothing. They are distinct from the closes a live stream can
 * end with: 1013 for a slow consumer (`src/ws/fanout.ts`) and 1001 for
 * server shutdown. The close reason is the error `code` itself: short,
 * stable, and well under RFC 6455's 123-byte reason limit.
 */
type WsRefusalCode =
  | Extract<
      ErrorCode,
      | 'bad_network'
      | 'unsupported'
      | 'payment_required'
      | 'payment_invalid'
      | 'internal_error'
      | 'unknown_pair'
    >
  | 'too_many_pairs'

export const WS_REFUSAL_CLOSE_CODES: Record<WsRefusalCode, number> = {
  bad_network: 4001,
  unsupported: 4002,
  payment_required: 4003,
  payment_invalid: 4004,
  internal_error: 4005,
  unknown_pair: 4006,
  too_many_pairs: 4007,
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

    // Before any payment is taken: a client that mistypes a pair must not pay
    // for a stream it never gets.
    const selection = selectPairs((req.query as any)?.pairs, network)
    if (!selection.ok) {
      refuse(socket, selection.code, 400, selection.message)
      return
    }
    const selectedPairs = selection.pairs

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
            setupStream(socket, network, selectedPairs)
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

    setupStream(socket, network, selectedPairs)
  })

  function setupStream(socket: any, network: NetworkName, selectedPairs: string[]) {
    const sendError = (code: string, message: string) => {
      if (socket.readyState === 1) {
        socket.send(JSON.stringify({ type: 'error', code, message }))
      }
    }

    app.log.info({ network }, '[ws] Connection authorized')
    socket.send(JSON.stringify({ type: 'status', message: 'Streaming active', network }))

    // Register with fan-out manager for backpressure-aware broadcasting
    const clientId = uuid()
    const unsubscribe = fanOutManager.register(selectedPairs, {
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

    socket.on('message', (raw: unknown) => {
      const text = typeof raw === 'string'
        ? raw
        : Buffer.isBuffer(raw)
          ? raw.toString('utf8')
          : Array.isArray(raw)
            ? Buffer.concat(raw).toString('utf8')
            : String(raw)

      if (Buffer.byteLength(text, 'utf8') > MAX_MESSAGE_BYTES) {
        sendError('message_too_large', `Message exceeds the ${MAX_MESSAGE_BYTES}-byte limit`)
        return
      }

      let parsed: any
      try {
        parsed = JSON.parse(text)
      } catch {
        sendError('invalid_json', 'Message must be valid JSON')
        return
      }

      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        sendError('invalid_message', 'Message must be a JSON object')
        return
      }

      const type = parsed.type
      if (type !== 'subscribe' && type !== 'unsubscribe') {
        sendError('invalid_message', 'Expected {"type":"subscribe"|"unsubscribe","pairs":[...]}')
        return
      }

      const rawPairs = parsed.pairs
      if (
        !Array.isArray(rawPairs) ||
        rawPairs.length === 0 ||
        rawPairs.some((p: unknown) => typeof p !== 'string' || p.trim().length === 0)
      ) {
        sendError('invalid_parameter', 'pairs must be a non-empty array of pair strings')
        return
      }

      if (rawPairs.length > MAX_PAIRS_PER_CONNECTION) {
        sendError('too_many_pairs', `At most ${MAX_PAIRS_PER_CONNECTION} pairs may be subscribed per connection`)
        return
      }

      const resolvedPairs: string[] = []
      for (const rawPair of rawPairs as string[]) {
        const pair = resolveWatchedPair(rawPair, network)
        if (!pair) {
          sendError('unknown_pair', `Unknown pair "${rawPair}" for network ${network}`)
          return
        }
        if (!resolvedPairs.includes(pair)) resolvedPairs.push(pair)
      }

      if (type === 'subscribe') {
        const current = fanOutManager.getClientPairs(clientId).filter(p => p !== '*')
        const next = new Set([...current, ...resolvedPairs])
        if (next.size > MAX_PAIRS_PER_CONNECTION) {
          sendError('too_many_pairs', `At most ${MAX_PAIRS_PER_CONNECTION} pairs may be subscribed per connection`)
          return
        }
        for (const pair of resolvedPairs) fanOutManager.subscribe(clientId, pair)
      } else {
        for (const pair of resolvedPairs) fanOutManager.unsubscribe(clientId, pair)
      }

      if (socket.readyState === 1) {
        socket.send(JSON.stringify({ type: 'subscribed', pairs: fanOutManager.getClientPairs(clientId) }))
      }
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