---
'lens': patch
---

Rewrite `examples/mcp-server/README.md` so it matches the server that
exists now (#769): the mainnet key is optional and only spends after an
explicit opt-in, both spend limits and the `paid_call` allow-list (empty
by default, refusing every paid call) are stated up front, one settings
table documents every `MCP_*` variable the example reads with its default,
all eight tools are described with when each one appears (the example as
shipped advertises `bazaar_search`, `paid_call` and `payment_budget`), the
sample startup and agent output match the current log lines, the
standalone client example names the allow-list and key settings it needs,
and the error table covers every code in `src/mcp/codes.ts`. A new drift
guard, `tests/mcp-example-readme.test.ts`, fails when a variable read by
`examples/mcp-server/run.ts` or `src/mcp/config.ts` is missing from the
README.
