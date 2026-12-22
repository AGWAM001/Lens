import { describe, it, expect } from 'vitest'
import { readBodyCapped } from '../src/mcp/limits'

/**
 * #893: a body cut by bytes can be cut through a character that takes more
 * than one byte. The half character used to be replaced with U+FFFD, the
 * "broken character" sign. That sign is three bytes long, so the result both
 * contained a broken character and was longer than the limit.
 *
 * `readBodyCapped` has two paths: a response with a readable stream, and one
 * without, which falls back to `res.text()`. Both are tested here.
 */

const REPLACEMENT = '\uFFFD'
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)
const byteLength = (text: string): number => utf8(text).byteLength

/** A response whose body arrives as the given chunks, in order. */
function streamed(chunks: Uint8Array[]): Response {
  let next = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (next < chunks.length) controller.enqueue(chunks[next++])
      else controller.close()
    },
  })
  return new Response(stream)
}

/** A response with no readable stream, as a test double or a buffering transport gives. */
function buffered(text: string): Response {
  return { text: async () => text } as unknown as Response
}

const paths: Array<[string, (text: string) => Response]> = [
  ['a stream', text => streamed([utf8(text)])],
  ['a stream of one-byte chunks', text => streamed([...utf8(text)].map(byte => Uint8Array.of(byte)))],
  ['no stream (res.text())', text => buffered(text)],
]

// A two-byte, a three-byte and a four-byte character, each after one ASCII letter.
const cuts: Array<[string, string, number, string]> = [
  ['é (2 bytes)', 'aéz', 2, 'a'],
  ['€ (3 bytes), after its first byte', 'a€z', 2, 'a'],
  ['€ (3 bytes), after its second byte', 'a€z', 3, 'a'],
  ['a four-byte character, after its first byte', 'a😀z', 2, 'a'],
  ['a four-byte character, after its second byte', 'a😀z', 3, 'a'],
  ['a four-byte character, after its third byte', 'a😀z', 4, 'a'],
]

describe.each(paths)('readBodyCapped with %s', (_name, respond) => {
  it.each(cuts)('drops the character when the cap falls inside %s', async (_what, body, maxBytes, expected) => {
    const result = await readBodyCapped(respond(body), maxBytes)

    expect(result.text).toBe(expected)
    expect(result.text).not.toContain(REPLACEMENT)
    expect(byteLength(result.text)).toBeLessThanOrEqual(maxBytes)
    expect(result.exceeded).toBe(true)
  })

  it.each([
    ['é', 'aéz', 3, 'aé'],
    ['€', 'a€z', 4, 'a€'],
    ['a four-byte character', 'a😀z', 5, 'a😀'],
  ])('keeps %s when the cap falls just after it', async (_what, body, maxBytes, expected) => {
    const result = await readBodyCapped(respond(body), maxBytes)

    expect(result.text).toBe(expected)
    expect(byteLength(result.text)).toBe(maxBytes)
    expect(result.exceeded).toBe(true)
  })

  it('returns an empty text when the cap is inside the first character', async () => {
    const result = await readBodyCapped(respond('€uro'), 2)

    expect(result).toEqual({ text: '', exceeded: true })
  })

  it('returns a body of exactly the cap whole, and not as exceeded', async () => {
    const body = 'aé€😀'
    const result = await readBodyCapped(respond(body), byteLength(body))

    expect(result).toEqual({ text: body, exceeded: false })
  })

  it('returns a body under the cap unchanged', async () => {
    const body = 'prix: 12 €, café, 😀'
    const result = await readBodyCapped(respond(body), 1024)

    expect(result).toEqual({ text: body, exceeded: false })
  })

  it('never returns a broken character or more than the cap, at any cap', async () => {
    const body = 'aé€😀b\u00e9\u20ac\u{1F600}c'
    for (let maxBytes = 0; maxBytes <= byteLength(body) + 1; maxBytes++) {
      const result = await readBodyCapped(respond(body), maxBytes)

      expect(result.text).not.toContain(REPLACEMENT)
      expect(byteLength(result.text)).toBeLessThanOrEqual(maxBytes)
      // What is returned is the start of the body, cut between two characters.
      expect(body.startsWith(result.text)).toBe(true)
      expect(result.exceeded).toBe(maxBytes < byteLength(body))
    }
  })
})

describe('readBodyCapped with a character split across two chunks', () => {
  const body = 'aé€😀z'
  const bytes = utf8(body)

  it('reads it correctly below the cap, wherever the chunks are split', async () => {
    for (let at = 1; at < bytes.byteLength; at++) {
      const result = await readBodyCapped(streamed([bytes.subarray(0, at), bytes.subarray(at)]), 1024)

      expect(result).toEqual({ text: body, exceeded: false })
    }
  })

  it('reads it correctly when the body ends exactly at the cap', async () => {
    // 'a' + the first byte of 'é', then its second byte: 3 bytes, cap 3.
    const result = await readBodyCapped(streamed([Uint8Array.of(0x61, 0xc3), Uint8Array.of(0xa9)]), 3)

    expect(result).toEqual({ text: 'aé', exceeded: false })
  })

  it('drops it when the cap falls inside it, in the second chunk', async () => {
    // '€' is e2 82 ac. The first chunk ends after e2; the cap ends after 82.
    const first = Uint8Array.of(0x61, 0xe2)
    const second = Uint8Array.of(0x82, 0xac, 0x7a)
    const result = await readBodyCapped(streamed([first, second]), 3)

    expect(result).toEqual({ text: 'a', exceeded: true })
  })

  it('drops it when the cap falls at the end of the first chunk', async () => {
    // The whole first chunk fits, and the first byte of the second passes the cap.
    const result = await readBodyCapped(streamed([Uint8Array.of(0x61, 0xe2), Uint8Array.of(0x82, 0xac)]), 2)

    expect(result).toEqual({ text: 'a', exceeded: true })
  })

  it('stops reading once the cap is passed', async () => {
    let pulled = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++
        controller.enqueue(utf8('€'.repeat(100)))
      },
    })

    const result = await readBodyCapped(new Response(stream), 400)

    // 100 euro signs are 300 bytes: the second chunk passes the cap of 400.
    expect(byteLength(result.text)).toBe(399)
    expect(result.text).toBe('€'.repeat(133))
    expect(result.exceeded).toBe(true)
    expect(pulled).toBeLessThan(10)
  })
})
