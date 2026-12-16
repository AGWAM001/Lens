/**
 * Declarations for `scripts/dropped-tests.mjs`.
 *
 * The guard stays plain JavaScript so the `No test case silently removed`
 * workflow can run it with `node` alone; this file lets the TypeScript test
 * suite import it under `tsconfig.check.json`.
 */

/** A case as a bare title, an `[file, title]` pair, or an object naming either. */
export type TestCaseInput =
  | string
  | [file: string | null | undefined, name: string | null | undefined]
  | {
      file?: string | null
      path?: string | null
      filename?: string | null
      filePath?: string | null
      source?: string | null
      name?: string | null
      title?: string | null
      test?: string | null
      case?: string | null
    }

export interface CanonicalTestCase {
  /** File the case lives in, or `undefined` when the input did not name one. */
  file: string | undefined
  /** Case title, or `null` when the input did not name one. */
  name: string | null
}

export interface MissingTestCase {
  name: string
  count: number
  file?: string
}

export interface CompareTestCasesResult {
  baseCount: number
  headCount: number
  missing: MissingTestCase[]
  missingCount: number
}

/** Blank out comments so declarations inside them are not counted. */
export function stripComments(source: string): string

/** Titles of every `it`/`test` declaration in the given source. */
export function extractTestCases(source: string): string[]

/** Map of title -> number of declarations across the given titles. */
export function countTestCases(names: string[]): Map<string, number>

/** Normalise a case entry into its `{ file, name }` form. */
export function canonicalTestCase(entry: TestCaseInput): CanonicalTestCase

/** Cases present on the base more often than in the merge result. */
export function compareTestCases(
  baseInput?: readonly TestCaseInput[] | null,
  headInput?: readonly TestCaseInput[] | null,
): CompareTestCasesResult
