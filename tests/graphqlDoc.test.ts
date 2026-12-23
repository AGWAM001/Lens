import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { StrKey } from '@stellar/stellar-sdk'
import { getNetworkConfig } from '../src/config'

/**
 * #930: docs/graphql.md says its examples "can be executed directly", but the
 * mainnet USDC issuer was mistyped on twelve lines, so a query copied from the
 * page got a "not tracked" error. Five commands were also wrapped in `[` and
 * `]`, so GitHub showed them as raw text, not as code.
 */

const DOC = readFileSync(join(__dirname, '..', 'docs', 'graphql.md'), 'utf8')
const USDC_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'

interface Found {
  address: string
  line: number
}

/** Every word that starts with `G` and has 40 or more capital letters and digits. */
export function addressLikeWordsIn(text: string): Found[] {
  const found: Found[] = []
  text.split(/\r?\n/).forEach((line, index) => {
    for (const match of line.matchAll(/(?<![A-Z0-9])G[A-Z0-9]{39,}(?![A-Z0-9])/g)) {
      found.push({ address: match[0], line: index + 1 })
    }
  })
  return found
}

/** The address-like words that are not a valid Stellar account address. */
export function invalidAddressesIn(text: string): string[] {
  return addressLikeWordsIn(text)
    .filter(found => !StrKey.isValidEd25519PublicKey(found.address))
    .map(found => `line ${found.line}: ${found.address}`)
}

/** Lines where a code fence is wrapped in a square bracket. */
export function bracketedFencesIn(text: string): string[] {
  const bad: string[] = []
  text.split(/\r?\n/).forEach((line, index) => {
    if (/^\s*\[```/.test(line) || /^\s*```\]/.test(line)) bad.push(`line ${index + 1}: ${line.trim()}`)
  })
  return bad
}

describe('addressLikeWordsIn', () => {
  it('finds an address inside a pair key, a JSON text and a table cell', () => {
    const text = [`| \`USDC:${USDC_ISSUER}/XLM\` |`, `"assetB": "USDC:${USDC_ISSUER}"`, 'no address here: GRAPHQL'].join('\n')
    expect(addressLikeWordsIn(text)).toEqual([
      { address: USDC_ISSUER, line: 1 },
      { address: USDC_ISSUER, line: 2 },
    ])
  })
})

describe('invalidAddressesIn', () => {
  it('accepts the real USDC issuer', () => {
    expect(invalidAddressesIn(`USDC:${USDC_ISSUER}`)).toEqual([])
  })

  it.each([
    ['a P where the 5 belongs', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPPPRE34K4KZVN'],
    ['one letter too many', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPPPPRE34K4KZVN'],
    ['two letters changed', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPPPRR34K4KZVN'],
  ])('refuses the mistyped form the page had: %s', (_name, address) => {
    expect(invalidAddressesIn(`"assetB": "USDC:${address}"`)).toEqual([`line 1: ${address}`])
  })
})

describe('bracketedFencesIn', () => {
  it('finds a fence with a bracket before or after it', () => {
    expect(bracketedFencesIn('[```bash\ncurl x\n```]\n\n```bash\ncurl y\n```')).toEqual([
      'line 1: [```bash',
      'line 3: ```]',
    ])
  })
})

describe('docs/graphql.md', () => {
  it('has only valid Stellar addresses', () => {
    const invalid = invalidAddressesIn(DOC)
    expect(invalid, `invalid address(es) in docs/graphql.md:\n  ${invalid.join('\n  ')}\n`).toEqual([])
    // Guards against a pattern that stops matching anything.
    expect(addressLikeWordsIn(DOC).length).toBeGreaterThanOrEqual(14)
  })

  it('uses the USDC issuer that the mainnet configuration has', () => {
    const issuers = new Set(addressLikeWordsIn(DOC).map(found => found.address))
    expect([...issuers]).toEqual([USDC_ISSUER])
    const mainnetKeys = getNetworkConfig('mainnet').pairs.map(pair => pair.pairKey)
    expect(mainnetKeys).toContain(`USDC:${USDC_ISSUER}/XLM`)
  })

  it('has no code fence wrapped in square brackets', () => {
    const bad = bracketedFencesIn(DOC)
    expect(bad, `bracketed code fence(s) in docs/graphql.md:\n  ${bad.join('\n  ')}\n`).toEqual([])
  })

  it('opens and closes every code fence', () => {
    const fences = DOC.split(/\r?\n/).filter(line => /^\s*```/.test(line))
    expect(fences.length % 2).toBe(0)
  })

  it('every pair key with an issuer is a real, sorted key', () => {
    const keys = [...DOC.matchAll(/[A-Z0-9]+:G[A-Z0-9]{55}\/[A-Z0-9:]+/g)].map(match => match[0])
    expect(keys.length).toBeGreaterThan(0)
    for (const key of keys) {
      expect(key.split('/')).toEqual([...key.split('/')].sort())
      expect(key).toBe(`USDC:${USDC_ISSUER}/XLM`)
    }
    // The text that was not a pair key at all is gone.
    expect(DOC).not.toContain('AQU:XLM:')
  })

  it('says the examples need mainnet and this pair', () => {
    const start = DOC.indexOf('## Queries & Runnable Examples')
    const intro = DOC.slice(start, DOC.indexOf('### 1.', start))
    expect(intro).toContain('STELLAR_NETWORK=mainnet')
    expect(intro).toContain('mainnet')
    expect(intro).toMatch(/watch/)
  })
})
