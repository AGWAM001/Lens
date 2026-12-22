/**
 * Typed hand-off between database initialization and backfill gap helpers.
 *
 * Keep this module dependency-light: gaps.ts is imported by API routes and
 * tests that intentionally mock only part of config.ts, so it must not load
 * db.ts (or evaluate config.db.url) just to access these handles.
 */
import type { PrismaClient } from '@prisma/client'
import type { Pool } from 'pg'

export interface BackfillDatabaseHandles {
  prisma: Pick<PrismaClient, 'ingestionGap'>
  pgPool: Pick<Pool, 'query'>
}

let databaseHandles: BackfillDatabaseHandles | null = null

/** Register the database clients once src/db.ts has initialized both of them. */
export function setBackfillDatabaseHandles(handles: BackfillDatabaseHandles | null): void {
  databaseHandles = handles
}

/** Return the registered handles, or null before database initialization. */
export function getBackfillDatabaseHandles(): BackfillDatabaseHandles | null {
  return databaseHandles
}
