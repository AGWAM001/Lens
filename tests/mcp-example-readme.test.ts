import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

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
