import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { LENS_GET_SPREADS_TOOL_NAME, LENS_GET_VOLUMES_TOOL_NAME } from '../src/mcp/marketTools'
import { LENS_GET_SPREADS_ARGUMENTS_SCHEMA, LENS_GET_VOLUMES_ARGUMENTS_SCHEMA } from '../src/mcp/toolSchemas'

/**
 * Drift guard for examples/mcp-server/README.md (#769).
 *
 * That page is what a newcomer reads before running a server that can sign
 * payments with a real key, and it fell behind the code: it contradicted
 * itself about whether the mainnet key is required, listed two of the
 * tools, and omitted most of the settings. This guard covers the settings
 * half of that drift the same way tests/readme.test.ts covers the root
 * README: every MCP_* variable read by the example entry point or by the
 * transport config must be named in the example README, so adding a new
 * variable without documenting it fails here instead of in front of a
 * reader.
 */

const readmePath = fileURLToPath(
  new URL('../examples/mcp-server/README.md', import.meta.url),
)
const sourcePaths = [
  fileURLToPath(new URL('../examples/mcp-server/run.ts', import.meta.url)),
  fileURLToPath(new URL('../src/mcp/config.ts', import.meta.url)),
]

/**
 * The MCP_* variables a source file reads from the environment:
 * `process.env.MCP_X`, `env.MCP_X`, the optional-chained forms, and the
 * bracket forms `process.env['MCP_X']` / `env["MCP_X"]`. Matching only
 * environment reads (rather than every MCP_* identifier) keeps constants
 * such as DEFAULT_MCP_METRICS_PATH out of the list: the metrics path is
 * fixed in code, not a setting a reader can change.
 */
export function mcpEnvVarsReadBy(source: string): string[] {
  const vars = new Set<string>()
  const patterns = [
    /(?:process\.env|env)\??\.(MCP_[A-Z0-9_]+)/g,
    /(?:process\.env|env)\??\[['"](MCP_[A-Z0-9_]+)['"]\]/g,
  ]
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) vars.add(match[1])
  }
  return [...vars].sort()
}

export function undocumentedVars(vars: string[], readme: string): string[] {
  return vars.filter((name) => !readme.includes(name))
}

function varsReadByExample(): string[] {
  const vars = new Set<string>()
  for (const path of sourcePaths) {
    for (const name of mcpEnvVarsReadBy(readFileSync(path, 'utf8'))) {
      vars.add(name)
    }
  }
  return [...vars].sort()
}

describe('MCP example README settings drift guard', () => {
  it('finds the MCP_* variables the example reads', () => {
    const vars = varsReadByExample()

    // A guard that extracts nothing would pass vacuously, so pin both the
    // shape of the extraction and a few variables from each source file.
    expect(vars.length).toBeGreaterThan(0)
    expect(vars).toContain('MCP_AGENT_SECRET_KEY_MAINNET')
    expect(vars).toContain('MCP_PAID_CALL_ALLOWED_HOSTS')
    expect(vars).toContain('MCP_TRANSPORT')
    expect(vars).toContain('MCP_HTTP_AUTH_TOKEN')
    // A code constant, not an environment variable.
    expect(vars).not.toContain('MCP_METRICS_PATH')
  })

  it('documents every MCP_* variable read by run.ts and src/mcp/config.ts', () => {
    const readme = readFileSync(readmePath, 'utf8')
    const missing = undocumentedVars(varsReadByExample(), readme)

    expect(
      missing,
      `examples/mcp-server/README.md must document: ${missing.join(', ')}`,
    ).toEqual([])
  })

  it('fails when one variable is removed from the README', () => {
    const readme = readFileSync(readmePath, 'utf8')
    const edited = readme.split('MCP_DAILY_SPEND_CEILING').join('REMOVED')
    expect(edited).not.toBe(readme)

    expect(undocumentedVars(varsReadByExample(), edited)).toContain(
      'MCP_DAILY_SPEND_CEILING',
    )
  })
})

/**
 * #929: the page said "eight tools" and listed eight, while the server has
 * ten. `lens_get_volumes` and `lens_get_spreads` were missing, so somebody
 * who built an agent from the page did not learn that they exist.
 */

/** The ten tools the server can advertise (src/mcp/server.ts, ListTools handler). */
const TEN_TOOLS = [
  'bazaar_search',
  'paid_call',
  'payment_budget',
  'lens_get_price',
  'lens_quote',
  'lens_list_pairs',
  'lens_get_pools',
  'lens_screen_pairs',
  LENS_GET_VOLUMES_TOOL_NAME,
  LENS_GET_SPREADS_TOOL_NAME,
]

/** The rows of the "Tools" table of the page: tool name to the cells after it. */
export function toolRowsIn(readme: string): Map<string, string[]> {
  const rows = new Map<string, string[]>()
  const start = readme.indexOf('\n## Tools')
  if (start === -1) return rows
  const next = readme.indexOf('\n## ', start + 1)
  const section = readme.slice(start, next === -1 ? undefined : next)
  for (const line of section.split(/\r?\n/)) {
    const match = /^\|\s*`([a-z_]+)`\s*\|(.*)\|\s*$/.exec(line)
    if (match) rows.set(match[1], match[2].split('|').map((cell) => cell.trim()))
  }
  return rows
}

export function toolsWithoutRow(tools: readonly string[], readme: string): string[] {
  const rows = toolRowsIn(readme)
  return tools.filter((name) => !rows.has(name))
}

/** Words written as `code` in a text. */
function codeWordsIn(text: string): string[] {
  return [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1])
}

describe('MCP example README tools table (#929)', () => {
  const readme = readFileSync(readmePath, 'utf8')
  const serverSource = readFileSync(
    fileURLToPath(new URL('../src/mcp/server.ts', import.meta.url)),
    'utf8',
  )

  it('the ten names are the tools the server code names', () => {
    expect(new Set(TEN_TOOLS).size).toBe(10)
    expect(LENS_GET_VOLUMES_TOOL_NAME).toBe('lens_get_volumes')
    expect(LENS_GET_SPREADS_TOOL_NAME).toBe('lens_get_spreads')
    // The three tools defined in server.ts itself are named there as text.
    for (const name of ['bazaar_search', 'paid_call', 'payment_budget']) {
      expect(serverSource).toContain(`name: '${name}'`)
    }
    // The server adds the two market tools to the list it advertises.
    expect(serverSource).toContain('tools.push(...lensMarketToolDefinitions())')
  })

  it('has a row for each of the ten tools, and no other row', () => {
    expect(toolsWithoutRow(TEN_TOOLS, readme)).toEqual([])
    expect([...toolRowsIn(readme).keys()].sort()).toEqual([...TEN_TOOLS].sort())
  })

  it.each(TEN_TOOLS)('fails when the row of %s is removed', (name) => {
    const edited = readme
      .split(/\r?\n/)
      .filter((line) => !line.startsWith(`| \`${name}\` |`))
      .join('\n')
    expect(edited).not.toBe(readme)

    expect(toolsWithoutRow(TEN_TOOLS, edited)).toEqual([name])
  })

  it('every row has the four columns filled', () => {
    for (const [name, cells] of toolRowsIn(readme)) {
      expect(cells, `row of ${name}`).toHaveLength(3)
      for (const cell of cells) expect(cell, `row of ${name}`).not.toBe('')
    }
  })

  it('gives the right numbers in the text', () => {
    expect(readme).toContain('The server can advertise ten tools')
    expect(readme).not.toContain('eight tools')
    expect(readme).toMatch(/The seven `lens_\*`\s+tools/)
    expect(readme).not.toMatch(/The five `lens_\*`/)
    const lensTools = TEN_TOOLS.filter((name) => name.startsWith('lens_'))
    expect(lensTools).toHaveLength(7)
    // The example itself still shows exactly three tools.
    expect(readme).toMatch(/sees exactly three\s+tools/)
  })

  it.each([
    [LENS_GET_VOLUMES_TOOL_NAME, LENS_GET_VOLUMES_ARGUMENTS_SCHEMA],
    [LENS_GET_SPREADS_TOOL_NAME, LENS_GET_SPREADS_ARGUMENTS_SCHEMA],
  ])('the arguments in the row of %s match the code', (name, schema) => {
    const description = toolRowsIn(readme).get(name)![0]
    const words = codeWordsIn(description)

    // Every argument of the schema is named, and asset is the only required one.
    const shape = schema.shape
    expect(Object.keys(shape).sort()).toEqual(['asset', 'network', 'window'])
    for (const argument of Object.keys(shape)) expect(words).toContain(argument)
    expect(shape.asset.isOptional()).toBe(false)
    expect(shape.window.isOptional()).toBe(true)
    expect(shape.network.isOptional()).toBe(true)
    expect(description).toMatch(/required `asset`/)
    expect(description).toMatch(/optional `window`/)
    expect(description).toMatch(/optional `network`/)

    // Every window the schema accepts is in the row, and no other window is.
    const windows = shape.window.unwrap().options as string[]
    const windowWords = words.filter((word) => /^\d+[mhd]$/.test(word))
    expect([...new Set(windowWords)].sort()).toEqual([...windows].sort())

    // Bare codes only: the schema refuses nothing by shape, but its text says so.
    expect(description).toContain('not `CODE:ISSUER`')
    expect(shape.asset.description).toContain('Not CODE:ISSUER')
  })

  it('names the default window of each tool as the code does', () => {
    const volumes = toolRowsIn(readme).get(LENS_GET_VOLUMES_TOOL_NAME)![0]
    const spreads = toolRowsIn(readme).get(LENS_GET_SPREADS_TOOL_NAME)![0]
    expect(LENS_GET_VOLUMES_ARGUMENTS_SCHEMA.shape.window.description).toContain('default 24h')
    expect(volumes).toContain('`24h` by default')
    expect(LENS_GET_SPREADS_ARGUMENTS_SCHEMA.shape.window.description).toContain('default 5m')
    expect(spreads).toContain('`5m` by default')
  })
})
