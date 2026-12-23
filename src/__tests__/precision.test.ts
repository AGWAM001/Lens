import { describe, it, expect } from 'vitest'
import {
  PRICE_DECIMAL_PLACES,
  VOLUME_DECIMAL_PLACES,
  formatPrice,
  formatVolume,
} from '../pricing/precision'

/**
 * #928: no test imported src/pricing/precision.ts, and `formatPrice` broke its
 * own promise for empty text: `Number('')` is 0, so a missing price was
 * reported as 0.
 */

describe('the scales', () => {
  it('are the scales of the database columns', () => {
    expect(PRICE_DECIMAL_PLACES).toBe(18)
    expect(VOLUME_DECIMAL_PLACES).toBe(7)
  })
})

describe('formatPrice', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['empty text', ''],
    ['text of spaces', '  '],
    ['a tab and a line break', '\t\n'],
    ['text that is not a number', 'abc'],
    ['a number with text after it', '1.5abc'],
    ['Infinity', Infinity],
    ['-Infinity', -Infinity],
    ['NaN', NaN],
    ['the text "Infinity"', 'Infinity'],
    ['the text "NaN"', 'NaN'],
  ])('gives null for %s, never 0', (_name, value) => {
    expect(formatPrice(value)).toBeNull()
  })

  it('gives 0 for a real 0, as text and as a number', () => {
    expect(formatPrice('0')).toBe(0)
    expect(formatPrice(0)).toBe(0)
    expect(formatPrice('0.000000000000000000')).toBe(0)
  })

  it('keeps a very small price', () => {
    expect(formatPrice('0.0000001')).toBe(0.0000001)
    expect(formatPrice(0.0000001)).toBe(0.0000001)
    expect(formatPrice('0.000000000000000001')).toBe(1e-18)
  })

  it.each([
    ['0.125', 0.125],
    ['1563.5', 1563.5],
    ['0.123456789012345678', 0.123456789012345678],
    [' 2.5 ', 2.5],
    ['1e-7', 1e-7],
    ['-0.5', -0.5],
  ])('reads the text %j', (text, expected) => {
    expect(formatPrice(text)).toBe(expected)
  })

  it('passes a number through', () => {
    expect(formatPrice(0.125)).toBe(0.125)
    expect(formatPrice(42)).toBe(42)
  })

  it('gives a number back as it is: 18 decimals are more than a double holds', () => {
    // The sum of 0.1 and 0.2 is not 0.3 in a double, and rounding at 18
    // decimals does not change that.
    expect(0.1 + 0.2).not.toBe(0.3)
    expect(formatPrice(0.1 + 0.2)).toBe(0.1 + 0.2)
    expect(formatPrice(1 / 3)).toBe(1 / 3)
  })

  it('does not round at 7 decimals as a volume does', () => {
    expect(formatPrice('0.12345678')).toBe(0.12345678)
  })
})

describe('formatVolume', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['empty text', ''],
    ['text of spaces', '  '],
    ['text that is not a number', 'abc'],
    ['Infinity', Infinity],
    ['NaN', NaN],
  ])('gives 0 for %s, because callers add volumes up', (_name, value) => {
    expect(formatVolume(value)).toBe(0)
  })

  it('a missing volume does not spoil a total', () => {
    const total = [formatVolume('1.5'), formatVolume(null), formatVolume(undefined), formatVolume('2')].reduce(
      (sum, volume) => sum + volume,
      0
    )
    expect(total).toBe(3.5)
  })

  it.each([
    ['1.23456784', 1.2345678],
    ['1.23456786', 1.2345679],
    ['0.00000004', 0],
    ['0.00000006', 0.0000001],
    [1.00000001, 1],
  ])('rounds %j to 7 decimals', (value, expected) => {
    expect(formatVolume(value)).toBe(expected)
  })

  it('keeps one stroop, and ordinary values', () => {
    expect(formatVolume('0.0000001')).toBe(0.0000001)
    expect(formatVolume('1500.25')).toBe(1500.25)
    expect(formatVolume(1500.25)).toBe(1500.25)
    expect(formatVolume('0')).toBe(0)
  })
})
