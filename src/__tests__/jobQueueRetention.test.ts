import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve, join, relative } from 'node:path'
import ts from 'typescript'
import { DEFAULT_JOB_OPTIONS, FINISHED_JOBS_KEPT_PER_QUEUE } from '../jobs/jobOptions'

const rootDir = resolve(__dirname, '../..')
const jobsDir = resolve(rootDir, 'src/jobs')

/**
 * The most finished jobs a queue may keep and still count as "a small
 * bounded recent count" (#695). The shared default keeps 100; anything
 * above this ceiling is the unbounded-growth bug coming back slowly.
 */
const MAX_FINISHED_JOBS_KEPT = 1_000

export interface QueueCreation {
  file: string
  line: number
  /** Why this queue's finished-job retention is missing or unbounded. */
  problems: string[]
}

/** Recursively collects the TypeScript job files under a directory. */
function getJobFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== '__tests__' && entry.name !== 'node_modules') {
        files.push(...getJobFiles(fullPath))
      }
    } else if (
      entry.isFile() &&
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.spec.ts') &&
      !entry.name.endsWith('.d.ts')
    ) {
      files.push(fullPath)
    }
  }
  return files.sort()
}

function unwrap(expr: ts.Expression): ts.Expression {
  let current = expr
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression
  }
  return current
}

function propertyName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text
  return undefined
}

/**
 * Finds every `new Queue(...)` (BullMQ's, under any import alias) in one
 * source file and reports the ones whose `defaultJobOptions` do not trim
 * both completed and failed jobs to a small bounded recent count.
 *
 * A queue passes when its `defaultJobOptions` is the shared
 * DEFAULT_JOB_OPTIONS from src/jobs/jobOptions.ts (possibly spread, with
 * any removeOnComplete/removeOnFail override itself bounded), or an
 * inline object whose removeOnComplete and removeOnFail are each a
 * bounded count: a number, or `{ count: <number> }`, between 1 and
 * MAX_FINISHED_JOBS_KEPT. `true` (keep none — failures stop being
 * inspectable), `false`/absent (keep everything forever, #695), an
 * age-only limit, and counts above the ceiling all fail.
 */
export function findQueueCreations(sourceCode: string, fileName: string): QueueCreation[] {
  const sourceFile = ts.createSourceFile(fileName, sourceCode, ts.ScriptTarget.Latest, true)

  // Local names bound to BullMQ's Queue class, to a `bullmq` namespace
  // import, and to the shared DEFAULT_JOB_OPTIONS.
  const queueClassNames = new Set<string>()
  const bullmqNamespaces = new Set<string>()
  const defaultJobOptionsNames = new Set<string>()
  // Simple `const x = <expr>` bindings, so options held in a variable or
  // spread from one are checked where they are defined, not waved through.
  const variableInitializers = new Map<string, ts.Expression>()

  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const specifier = statement.moduleSpecifier.text
      const bindings = statement.importClause?.namedBindings
      if (!bindings) continue
      if (ts.isNamespaceImport(bindings)) {
        if (specifier === 'bullmq') bullmqNamespaces.add(bindings.name.text)
        continue
      }
      for (const element of bindings.elements) {
        const importedName = (element.propertyName ?? element.name).text
        if (specifier === 'bullmq' && importedName === 'Queue') {
          queueClassNames.add(element.name.text)
        }
        if (
          (specifier === './jobOptions' || specifier.endsWith('/jobs/jobOptions')) &&
          importedName === 'DEFAULT_JOB_OPTIONS'
        ) {
          defaultJobOptionsNames.add(element.name.text)
        }
      }
    }
  }

  function collectVariables(node: ts.Node) {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      !variableInitializers.has(node.name.text)
    ) {
      variableInitializers.set(node.name.text, node.initializer)
    }
    ts.forEachChild(node, collectVariables)
  }
  collectVariables(sourceFile)

  function resolveVariable(expr: ts.Expression, seen: ReadonlySet<string>): ts.Expression {
    const unwrapped = unwrap(expr)
    if (ts.isIdentifier(unwrapped) && !seen.has(unwrapped.text)) {
      const initializer = variableInitializers.get(unwrapped.text)
      if (initializer) return resolveVariable(initializer, new Set([...seen, unwrapped.text]))
    }
    return unwrapped
  }

  function isBoundedCount(expr: ts.Expression): boolean {
    const resolved = resolveVariable(expr, new Set())
    if (!ts.isNumericLiteral(resolved)) return false
    const count = Number(resolved.text)
    return Number.isInteger(count) && count >= 1 && count <= MAX_FINISHED_JOBS_KEPT
  }

  /** removeOnComplete/removeOnFail value: bounded count, in either form. */
  function isBoundedKeepJobs(expr: ts.Expression): boolean {
    const resolved = resolveVariable(expr, new Set())
    if (ts.isNumericLiteral(resolved)) return isBoundedCount(resolved)
    if (!ts.isObjectLiteralExpression(resolved)) return false
    for (const property of resolved.properties) {
      if (
        ts.isPropertyAssignment(property) &&
        propertyName(property.name) === 'count'
      ) {
        return isBoundedCount(property.initializer)
      }
    }
    return false
  }

  interface RetentionState {
    removeOnComplete?: boolean
    removeOnFail?: boolean
  }

  /**
   * Evaluates a defaultJobOptions expression in property order (later
   * properties and spreads win, as in JS), recording whether each of
   * removeOnComplete/removeOnFail ends up bounded.
   */
  function retentionState(
    expr: ts.Expression,
    seen: ReadonlySet<string> = new Set()
  ): RetentionState {
    const unwrapped = unwrap(expr)
    if (ts.isIdentifier(unwrapped) && defaultJobOptionsNames.has(unwrapped.text)) {
      return { removeOnComplete: true, removeOnFail: true }
    }
    const resolved = resolveVariable(unwrapped, seen)
    if (!ts.isObjectLiteralExpression(resolved)) return {}

    const state: RetentionState = {}
    for (const property of resolved.properties) {
      if (ts.isSpreadAssignment(property)) {
        Object.assign(state, retentionState(property.expression, seen))
      } else if (ts.isPropertyAssignment(property)) {
        const name = propertyName(property.name)
        if (name === 'removeOnComplete' || name === 'removeOnFail') {
          state[name] = isBoundedKeepJobs(property.initializer)
        }
      } else if (ts.isShorthandPropertyAssignment(property)) {
        const name = property.name.text
        if (name === 'removeOnComplete' || name === 'removeOnFail') {
          state[name] = isBoundedKeepJobs(property.name)
        }
      }
    }
    return state
  }

  /** The defaultJobOptions value from a Queue options object, if present. */
  function defaultJobOptionsOf(
    expr: ts.Expression,
    seen: ReadonlySet<string> = new Set()
  ): ts.Expression | undefined {
    const resolved = resolveVariable(expr, seen)
    if (!ts.isObjectLiteralExpression(resolved)) return undefined
    let found: ts.Expression | undefined
    for (const property of resolved.properties) {
      if (ts.isSpreadAssignment(property)) {
        found = defaultJobOptionsOf(property.expression, seen) ?? found
      } else if (
        ts.isPropertyAssignment(property) &&
        propertyName(property.name) === 'defaultJobOptions'
      ) {
        found = property.initializer
      } else if (
        ts.isShorthandPropertyAssignment(property) &&
        property.name.text === 'defaultJobOptions'
      ) {
        found = property.name
      }
    }
    return found
  }

  const creations: QueueCreation[] = []

  function visit(node: ts.Node) {
    if (ts.isNewExpression(node)) {
      const callee = node.expression
      const isQueue =
        (ts.isIdentifier(callee) && queueClassNames.has(callee.text)) ||
        (ts.isPropertyAccessExpression(callee) &&
          ts.isIdentifier(callee.expression) &&
          bullmqNamespaces.has(callee.expression.text) &&
          callee.name.text === 'Queue')
      if (isQueue) {
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart())
        const problems: string[] = []
        const optionsArg = node.arguments?.[1]
        const defaultJobOptions = optionsArg ? defaultJobOptionsOf(optionsArg) : undefined
        if (!defaultJobOptions) {
          problems.push(
            'queue created without defaultJobOptions, so BullMQ keeps every ' +
              'completed and failed job in Redis forever'
          )
        } else {
          const state = retentionState(defaultJobOptions)
          for (const name of ['removeOnComplete', 'removeOnFail'] as const) {
            if (state[name] !== true) {
              problems.push(
                `defaultJobOptions.${name} is missing or not a small bounded ` +
                  `recent count (1-${MAX_FINISHED_JOBS_KEPT})`
              )
            }
          }
        }
        creations.push({ file: fileName, line: line + 1, problems })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)

  return creations
}

describe('finished background jobs are trimmed from Redis (#695)', () => {
  it('pins the shared default: one attempt, 100 completed and 100 failed kept', () => {
    expect(FINISHED_JOBS_KEPT_PER_QUEUE).toBe(100)
    expect(DEFAULT_JOB_OPTIONS).toEqual({
      attempts: 1,
      removeOnComplete: { count: 100 },
      removeOnFail: { count: 100 },
    })
  })

  it('every queue created in src/jobs/ trims completed and failed jobs', () => {
    const creations: QueueCreation[] = []
    for (const file of getJobFiles(jobsDir)) {
      creations.push(
        ...findQueueCreations(readFileSync(file, 'utf8'), relative(rootDir, file))
      )
    }

    // The guard must actually see the queues it exists for — if the scan
    // silently found nothing, it would pass while protecting nothing.
    const filesWithQueues = [...new Set(creations.map((c) => c.file))]
    expect(filesWithQueues).toEqual(
      expect.arrayContaining([
        'src/jobs/aggregateRefresh.ts',
        'src/jobs/auditRetention.ts',
        'src/jobs/lendingRateRetention.ts',
        'src/jobs/oracleRetention.ts',
        'src/jobs/pricePointsPartitionJob.ts',
        'src/jobs/pricePointsRetention.ts',
        'src/jobs/scheduledJob.ts',
        'src/jobs/snapshotRetention.ts',
        'src/jobs/venueReconciliation.ts',
      ])
    )
    expect(creations.length).toBeGreaterThanOrEqual(9)

    const offending = creations.filter((c) => c.problems.length > 0)
    if (offending.length > 0) {
      const formatted = offending
        .map((c) => c.problems.map((p) => `  - ${c.file}:${c.line}: ${p}`).join('\n'))
        .join('\n')
      expect.fail(
        `Found ${offending.length} BullMQ queue(s) in src/jobs/ that would keep ` +
          `finished jobs in Redis without a small bounded limit (#695):\n${formatted}\n\n` +
          `Create the queue with defaultJobOptions: DEFAULT_JOB_OPTIONS ` +
          `(from './jobOptions'), or inline removeOnComplete/removeOnFail ` +
          `with a bounded count.`
      )
    }
  })

  it('fails a new job file whose queue omits the retention options', () => {
    const sample = `
      import { Queue, Worker } from 'bullmq'
      export function createNewJobQueue() {
        return new Queue('testnet:new-job', { connection: { host: 'localhost' } })
      }
    `
    const creations = findQueueCreations(sample, 'src/jobs/newJob.ts')
    expect(creations).toHaveLength(1)
    expect(creations[0].problems).toHaveLength(1)
    expect(creations[0].problems[0]).toMatch(/without defaultJobOptions/)
  })

  it('fails attempts-only, keep-none, keep-everything and oversized counts', () => {
    const cases: Array<[string, string]> = [
      ['attempts only', `{ attempts: 1 }`],
      ['keep none', `{ removeOnComplete: true, removeOnFail: true }`],
      ['keep everything', `{ removeOnComplete: false, removeOnFail: { count: 100 } }`],
      ['zero kept', `{ removeOnComplete: { count: 0 }, removeOnFail: { count: 100 } }`],
      ['oversized count', `{ removeOnComplete: { count: 100000 }, removeOnFail: { count: 100 } }`],
      ['age only', `{ removeOnComplete: { age: 86400 }, removeOnFail: { count: 100 } }`],
      ['one side missing', `{ removeOnComplete: { count: 100 } }`],
    ]
    for (const [label, options] of cases) {
      const sample = `
        import { Queue } from 'bullmq'
        export const queue = new Queue('q', {
          connection: { host: 'localhost' },
          defaultJobOptions: ${options},
        })
      `
      const creations = findQueueCreations(sample, 'src/jobs/sample.ts')
      expect(creations, label).toHaveLength(1)
      expect(creations[0].problems.length, label).toBeGreaterThan(0)
    }
  })

  it('accepts the shared options, an alias of them, and bounded inline counts', () => {
    const cases: Array<[string, string]> = [
      [
        'shared options',
        `import { Queue } from 'bullmq'
         import { DEFAULT_JOB_OPTIONS } from './jobOptions'
         export const queue = new Queue('q', { connection: {}, defaultJobOptions: DEFAULT_JOB_OPTIONS })`,
      ],
      [
        'aliased shared options, spread with a bounded override',
        `import { Queue } from 'bullmq'
         import { DEFAULT_JOB_OPTIONS as SHARED } from './jobOptions'
         export const queue = new Queue('q', {
           connection: {},
           defaultJobOptions: { ...SHARED, removeOnFail: { count: 50 } },
         })`,
      ],
      [
        'bounded inline counts, both forms',
        `import { Queue } from 'bullmq'
         export const queue = new Queue('q', {
           connection: {},
           defaultJobOptions: { attempts: 1, removeOnComplete: 100, removeOnFail: { count: 100 } },
         })`,
      ],
      [
        'options held in a variable',
        `import { Queue } from 'bullmq'
         import { DEFAULT_JOB_OPTIONS } from './jobOptions'
         const queueOptions = { connection: {}, defaultJobOptions: DEFAULT_JOB_OPTIONS }
         export const queue = new Queue('q', queueOptions)`,
      ],
    ]
    for (const [label, sample] of cases) {
      const creations = findQueueCreations(sample, 'src/jobs/sample.ts')
      expect(creations, label).toHaveLength(1)
      expect(creations[0].problems, label).toEqual([])
    }
  })

  it('sees through a renamed Queue import and a bullmq namespace import', () => {
    const aliased = `
      import { Queue as BullQueue } from 'bullmq'
      export const queue = new BullQueue('q', { connection: {} })
    `
    expect(findQueueCreations(aliased, 'src/jobs/sample.ts')[0].problems).toHaveLength(1)

    const namespaced = `
      import * as bullmq from 'bullmq'
      export const queue = new bullmq.Queue('q', { connection: {} })
    `
    expect(findQueueCreations(namespaced, 'src/jobs/sample.ts')[0].problems).toHaveLength(1)
  })

  it('fails when a spread of the shared options is overridden back to unbounded', () => {
    const sample = `
      import { Queue } from 'bullmq'
      import { DEFAULT_JOB_OPTIONS } from './jobOptions'
      export const queue = new Queue('q', {
        connection: {},
        defaultJobOptions: { ...DEFAULT_JOB_OPTIONS, removeOnComplete: false },
      })
    `
    const creations = findQueueCreations(sample, 'src/jobs/sample.ts')
    expect(creations[0].problems).toHaveLength(1)
    expect(creations[0].problems[0]).toMatch(/removeOnComplete/)
  })
})
