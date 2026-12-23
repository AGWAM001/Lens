# WebSocket pair subscriptions

`GET /ws` streams `price_update` frames. A client can receive every pair the
network watches (the default) or subscribe to a chosen set of pairs.

## Choose pairs on connect

Pass a comma-separated `pairs` query parameter:

```
ws://host/ws?network=testnet&pairs=USDC/XLM,AQUA/XLM
```

Each entry can be a full pair key (`USDC:ISSUER/XLM`) or the short code form
(`USDC/XLM`) when exactly one watched pair has those codes. An unknown or
unwatched pair is rejected with an `error` frame that names it, and the socket
closes with code 4006 (`unknown_pair`). More than 32 pairs are rejected the same
way, with code 4007 (`too_many_pairs`).

On a server that charges for the stream, both are checked before the payment, so
a mistyped pair costs nothing.

A client that names no pair keeps the wildcard behaviour: it receives every
pair on its network.

## Change pairs after connect

Send a JSON text message:

```json
{"type":"subscribe","pairs":["USDC/XLM"]}
```

```json
{"type":"unsubscribe","pairs":["USDC/XLM"]}
```

Both messages are answered with the resulting subscription set:

```json
{"type":"subscribed","pairs":["USDC:XLM_ISSUER/XLM"]}
```

A wildcard client that sends `subscribe` leaves wildcard mode and receives only
the pairs it names.

## Frames

| Frame | Meaning |
| --- | --- |
| `{"type":"status","message":"Streaming active","network":"testnet"}` | Connection accepted |
| `{"type":"price_update","pair":"...","network":"...","price":1.23,"previousPrice":1.2,"ts":"..."}` | Price update for a subscribed pair |
| `{"type":"subscribed","pairs":["..."]}` | Confirmation after `subscribe` or `unsubscribe` |
| `{"type":"error","code":"...","message":"..."}` | Invalid request or message |

Error codes:

- `invalid_json` — the message is not valid JSON.
- `invalid_message` — the message is not an object with `type` set to
  `subscribe` or `unsubscribe`.
- `invalid_parameter` — `pairs` is missing, empty, or not a list of strings.
- `unknown_pair` — a requested pair is not watched on this network. The message
  names the pair.
- `too_many_pairs` — the connection would hold more than 32 pairs.
- `message_too_large` — the message is over 4096 bytes.

A bad message gets an `error` frame and the socket stays open.

## Limits

- At most 32 pairs per connection.
- At most 4096 bytes per incoming message.

Unregistering (or closing) a multi-pair client removes it from every pair
bucket and returns the client gauges to zero.
