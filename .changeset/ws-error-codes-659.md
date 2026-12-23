---
'lens': patch
---

Give every `/ws` refusal a consistent error frame and a meaningful close code.

Refused websocket connections previously sent five differently shaped error
frames — some with no `code`, some with no `status` — and then closed with no
code at all, which clients see as 1005 ("no status code"). Every refusal now
sends `{ type: 'error', code, status, message }`, with `code` drawn from the
same `ERROR_CODES` set the HTTP API emits (`bad_network`, `unsupported`,
`payment_required`, `payment_invalid`, `internal_error`), `requirements` kept
on the 402 `payment_required` frame, and only the generic message plus
`correlationId` on `internal_error`. The socket then closes with a documented
private-use code (4001–4007, one per refusal) and the error code as the close
reason, so a client can tell refusals apart from the close alone. A network
with no x402 payment address while the other network has one is now refused
as `unsupported`, matching the HTTP payment gate; when x402 is configured for
no network at all, streaming stays free as before. The two refusals of the
`pairs` query parameter, `unknown_pair` and `too_many_pairs`, work the same way.
