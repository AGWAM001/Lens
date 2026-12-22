import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  getBackfillDatabaseHandles,
  setBackfillDatabaseHandles,
  type BackfillDatabaseHandles,
} from '../backfill/handles'

describe('backfill database handle boundary', () => {
  beforeEach(() => {
    setBackfillDatabaseHandles(null)
  })

  it('keeps the handle provider empty until database startup registers clients', () => {
    expect(getBackfillDatabaseHandles()).toBeNull()
  })

  it('stores Prisma and pg handles together behind a typed boundary', () => {
    const handles: BackfillDatabaseHandles = {
      prisma: { ingestionGap: {} } as unknown as BackfillDatabaseHandles['prisma'],
      pgPool: { query: vi.fn() } as unknown as BackfillDatabaseHandles['pgPool'],
    }

    setBackfillDatabaseHandles(handles)

    expect(getBackfillDatabaseHandles()).toBe(handles)
  })

  it('allows gap helpers to load when config is only partially mocked', async () => {
    vi.resetModules()
    vi.doMock('../config', () => ({ config: {} }))

    try {
      const { detectGaps, findOverlappingGaps } = await import('../backfill/gaps')

      await expect(
        detectGaps({
          network: 'testnet',
          pair: 'XLM/USDC',
          source: 'SDEX',
        }),
      ).resolves.toEqual([])

      await expect(
        findOverlappingGaps({
          network: 'testnet',
          pair: 'XLM/USDC',
          start: new Date('2026-10-15T00:00:00.000Z'),
          end: new Date('2026-10-15T01:00:00.000Z'),
        }),
      ).resolves.toEqual([])
    } finally {
      vi.doUnmock('../config')
      vi.resetModules()
      setBackfillDatabaseHandles(null)
    }
  })
})
