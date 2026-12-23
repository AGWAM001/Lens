import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Counter, Gauge, Histogram } from 'prom-client'
import { register } from '../src/metrics'
import { JOB_NAMES } from '../src/jobs/jobMetrics'
import { getNetworkConfig } from '../src/config'

/**
 * #901: docs/ingest-metrics.md gave queries such as
 * `trades_ingested_total{pair="XLM/USDC"}`. They return nothing: the `pair`
 * label holds the stored pair key, with the issuer and with the two sides
 * sorted. The page was also behind the code: six metrics were in no document,
 * and the job numbers counted seven jobs where there are eight.
 */

const ROOT = join(__dirname, '..')
const INGEST_DOC = readFileSync(join(ROOT, 'docs/ingest-metrics.md'), 'utf8')
const LOGGING_DOC = readFileSync(join(ROOT, 'docs/logging.md'), 'utf8')

/** The six metrics that no document described before #901. */
const SIX_METRICS = [
  'ingester_restarts_total',
  'price_points_accepted_total',
  'price_points_quarantined_total',
  'horizon_rate_limit_remaining',
  'ingest_cycle_duration_seconds',
  'ingest_errors_total',
] as const

interface TableRow {
  type: string
  labels: string[]
}

/** The rows of the "Metric | Type | Labels" tables of a page, by metric name. */
export function metricRowsIn(doc: string): Map<string, TableRow> {
  const rows = new Map<string, TableRow>()
  for (const line of doc.split(/\r?\n/)) {
    const match = /^\|\s*`([a-z_]+)`\s*\|\s*(Counter|Gauge|Histogram)\s*\|\s*(.*?)\s*\|\s*$/.exec(line)
    if (!match) continue
    rows.set(match[1], { type: match[2], labels: [...match[3].matchAll(/`([^`]+)`/g)].map(m => m[1]) })
  }
  return rows
}

/** The names of `wanted` that have no row in a metric table of the page. */
export function missingMetrics(doc: string, wanted: readonly string[]): string[] {
  const rows = metricRowsIn(doc)
  return wanted.filter(name => !rows.has(name))
}

/** Every value given to a `pair="…"` selector on a page. */
export function pairValuesIn(doc: string): string[] {
  return [...doc.matchAll(/pair="([^"]*)"/g)].map(match => match[1])
}

/** Type and labels of a metric as src/metrics.ts registers it. */
function registered(name: string): TableRow {
  const metric = register.getSingleMetric(name)
  expect(metric, `${name} is not registered in src/metrics.ts`).toBeDefined()
  const type =
    metric instanceof Counter ? 'Counter' : metric instanceof Gauge ? 'Gauge' : metric instanceof Histogram ? 'Histogram' : 'other'
  const labels = [...((metric as unknown as { labelNames: string[] }).labelNames ?? [])]
  return { type, labels }
}

describe('metricRowsIn', () => {
  it('reads name, type and labels from a table row', () => {
    const rows = metricRowsIn('| Metric | Type | Labels |\n| --- | --- | --- |\n| `a_total` | Counter | `x`, `y` |\n| `b` | Gauge | none |')
    expect(rows.get('a_total')).toEqual({ type: 'Counter', labels: ['x', 'y'] })
    expect(rows.get('b')).toEqual({ type: 'Gauge', labels: [] })
    expect(rows.size).toBe(2)
  })
})

describe('the six metrics in docs/ingest-metrics.md', () => {
  it('are all in the table', () => {
    expect(missingMetrics(INGEST_DOC, SIX_METRICS)).toEqual([])
  })

  it.each(SIX_METRICS)('%s has the type and the labels that src/metrics.ts gives it', name => {
    const row = metricRowsIn(INGEST_DOC).get(name)
    expect(row, `${name} has no row in docs/ingest-metrics.md`).toBeDefined()
    const real = registered(name)
    expect(row!.type).toBe(real.type)
    expect([...row!.labels].sort()).toEqual([...real.labels].sort())
  })

  it.each(SIX_METRICS)('removing %s from the page is noticed', name => {
    const without = INGEST_DOC.split(name).join('removed_metric_name')
    expect(missingMetrics(without, SIX_METRICS)).toEqual([name])
  })

  it('every other row of the page also matches a registered metric', () => {
    for (const [name, row] of metricRowsIn(INGEST_DOC)) {
      const real = registered(name)
      expect({ name, type: row.type, labels: [...row.labels].sort() }).toEqual({
        name,
        type: real.type,
        labels: [...real.labels].sort(),
      })
    }
  })

  it('names the three categories the runner really sets', () => {
    const runner = readFileSync(join(ROOT, 'src/ingest/venues/runner.ts'), 'utf8')
    for (const category of ['rate_limit', 'timeout', 'other']) {
      expect(runner).toContain(`'${category}'`)
      expect(INGEST_DOC).toContain(`\`${category}\``)
    }
  })
})

describe('the pair label in the examples', () => {
  const MAINNET_KEYS = getNetworkConfig('mainnet').pairs.map(pair => pair.pairKey)
  const EXAMPLE = 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN/XLM'

  it('the example is a key that the mainnet configuration really has', () => {
    expect(MAINNET_KEYS).toContain(EXAMPLE)
  })

  it.each([
    ['docs/ingest-metrics.md', INGEST_DOC],
    ['docs/logging.md', LOGGING_DOC],
  ])('%s does not use the short pair name anywhere', (_name, doc) => {
    expect(doc).not.toContain('XLM/USDC')
    expect(doc).not.toContain('USDC/XLM"')
  })

  it.each([
    ['docs/ingest-metrics.md', INGEST_DOC, 2],
    ['docs/logging.md', LOGGING_DOC, 1],
  ])('every pair="…" in %s is a real pair key, written in full', (_name, doc, atLeast) => {
    const values = pairValuesIn(doc)
    expect(values.length).toBeGreaterThanOrEqual(atLeast)
    for (const value of values) {
      expect(MAINNET_KEYS, `pair="${value}" is not a pair key of the mainnet configuration`).toContain(value)
      // Sorted, as makePairKey leaves it.
      expect(value.split('/')).toEqual([...value.split('/')].sort())
    }
  })

  it('the label table shows the key, and the page explains once how it is built', () => {
    expect(INGEST_DOC).toMatch(new RegExp(`\\| \`pair\` \\| \`${EXAMPLE.replace('/', '\\/')}\``))
    expect(INGEST_DOC.match(/^## The `pair` label$/gm)).toHaveLength(1)
    expect(INGEST_DOC).toContain('makePairKey')
    expect(LOGGING_DOC).toContain('ingest-metrics.md#the-pair-label')
  })
})

describe('the job numbers', () => {
  const WORDS = ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve']
  const jobs = JOB_NAMES.length

  it('match JOB_NAMES: jobs x 2 networks x 2 outcomes, and jobs x 2 networks', () => {
    expect(INGEST_DOC).toMatch(new RegExp(`${WORDS[jobs]} jobs, two\\s+networks, two outcomes: at most ${jobs * 4} series`))
    expect(INGEST_DOC).toMatch(new RegExp(`\`jobs x networks\`: at most ${jobs * 2} series each`))
  })

  it('every job name of JOB_NAMES is on the page', () => {
    for (const job of JOB_NAMES) expect(INGEST_DOC).toContain(`\`${job}\``)
  })
})
