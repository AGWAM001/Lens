import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

/**
 * #900: ten links in the two mainnet guides were written as
 * `../../issues/113`. From a file in `docs/` that path leads to
 * `…/Lens/blob/issues/113`, a 404, and nothing checked links in all of
 * `docs/`.
 *
 * This reads every `.md` file in `docs/` (subfolders too) and in the top
 * folder, and fails when a relative link names a file or folder that does not
 * exist. Outside addresses are not checked: tests must not need the network.
 */

const ROOT = resolve(__dirname, '..')

export interface DocLink {
  /** The address as written, with any `#part`. */
  url: string
  /** 1-based line the link is on. */
  line: number
}

/** Every `.md` file under `dir`, subfolders too. */
function markdownFilesIn(dir: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) found.push(...markdownFilesIn(full))
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) found.push(full)
  }
  return found
}

/** The `.md` files this test covers: the top folder (not its subfolders) and all of `docs/`. */
function coveredFiles(): string[] {
  const top = readdirSync(ROOT, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.md'))
    .map(entry => join(ROOT, entry.name))
  return [...top, ...markdownFilesIn(join(ROOT, 'docs'))].sort()
}

/**
 * The links of a Markdown text: `[text](address)` and `![alt](address)`.
 *
 * Code is not prose, so a fenced block and an inline `code` span are skipped:
 * `arr[i](x)` in an example is not a link. An address may carry a title,
 * `(file.md "Title")`, or be wrapped in `<…>`; both are removed.
 */
export function linksIn(markdown: string): DocLink[] {
  const links: DocLink[] = []
  let fence: string | null = null

  markdown.split(/\r?\n/).forEach((rawLine, index) => {
    const marker = /^\s*(```+|~~~+)/.exec(rawLine)?.[1]
    if (marker) {
      if (fence === null) fence = marker[0]
      else if (marker[0] === fence) fence = null
      return
    }
    if (fence !== null) return

    const line = rawLine.replace(/`[^`]*`/g, match => ' '.repeat(match.length))
    const pattern = /\[(?:[^\]\\]|\\.)*\]\(\s*(<[^>]*>|[^)\s]*)(?:\s+["'][^"']*["'])?\s*\)/g
    let match: RegExpExecArray | null
    while ((match = pattern.exec(line)) !== null) {
      const url = match[1].replace(/^<|>$/g, '')
      if (url !== '') links.push({ url, line: index + 1 })
    }
  })

  return links
}

/** Is this an address the test leaves alone: an outside one, mail, or a place on the same page? */
export function isSkipped(url: string): boolean {
  return /^(https?:)?\/\//i.test(url) || /^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('#')
}

/** Where a relative link of `file` points on disk, without the part after `#` or `?`. */
export function targetOf(file: string, url: string): string {
  const path = decodeURIComponent(url.split('#')[0].split('?')[0])
  // A leading "/" means the top of the repository on GitHub.
  return path.startsWith('/') ? join(ROOT, path) : resolve(dirname(file), path)
}

/** The relative links of `file` whose file or folder does not exist. */
export function brokenLinksIn(file: string, markdown: string): string[] {
  const name = relative(ROOT, file).replace(/\\/g, '/')
  return linksIn(markdown)
    .filter(link => !isSkipped(link.url))
    .filter(link => !existsSync(targetOf(file, link.url)))
    .map(link => `${name}:${link.line} -> ${link.url}`)
}

describe('linksIn', () => {
  it('finds links and images, with the line each is on', () => {
    const text = ['# Title', '', 'See [the guide](guide.md) and ![a picture](img/a.png).', '[last](../x.md#part)'].join('\n')
    expect(linksIn(text)).toEqual([
      { url: 'guide.md', line: 3 },
      { url: 'img/a.png', line: 3 },
      { url: '../x.md#part', line: 4 },
    ])
  })

  it('reads the Windows line ending too', () => {
    expect(linksIn('one\r\n[two](two.md)\r\n')).toEqual([{ url: 'two.md', line: 2 }])
  })

  it('removes a title and angle brackets from the address', () => {
    expect(linksIn('[a](a.md "A title") [b](<b c.md>)').map(link => link.url)).toEqual(['a.md', 'b c.md'])
  })

  it('skips fenced code and inline code', () => {
    const text = ['```ts', 'const x = list[i](missing.md)', '```', 'Use `arr[0](gone.md)` here.', '~~~', '[no](no.md)', '~~~', '[yes](yes.md)'].join('\n')
    expect(linksIn(text)).toEqual([{ url: 'yes.md', line: 8 }])
  })

  it('finds a link inside a table cell', () => {
    expect(linksIn('| [#113](../../issues/113) | text |').map(link => link.url)).toEqual(['../../issues/113'])
  })
})

describe('isSkipped', () => {
  it.each(['http://example.com', 'https://github.com/Divinity-Labs/Lens/issues/113', 'mailto:someone@example.com', '#a-heading', '//example.com/x'])(
    'leaves %s alone',
    url => expect(isSkipped(url)).toBe(true)
  )

  it.each(['backup-restore.md', '../README.md', './x.md#part', '../../issues/113', '/docs/x.md'])('checks %s', url =>
    expect(isSkipped(url)).toBe(false)
  )
})

describe('brokenLinksIn', () => {
  const file = join(ROOT, 'docs', 'DUAL_NETWORK.md')

  it('reports the form of link that #900 is about, with the file and the line', () => {
    expect(brokenLinksIn(file, 'intro\n| [#113](../../issues/113) |')).toEqual([
      'docs/DUAL_NETWORK.md:2 -> ../../issues/113',
    ])
  })

  it('accepts a file, a folder, and a file with a part after #', () => {
    const text = '[a](backup-restore.md) [b](../src) [c](backup-restore.md#restore) [d](../README.md?plain=1)'
    expect(brokenLinksIn(file, text)).toEqual([])
  })

  it('reports a file that does not exist even when it has a part after #', () => {
    expect(brokenLinksIn(file, '[a](no-such-page.md#part)')).toEqual(['docs/DUAL_NETWORK.md:1 -> no-such-page.md#part'])
  })

  it('does not report outside addresses, mail or same-page links', () => {
    const text = '[a](https://github.com/Divinity-Labs/Lens/issues/113) [b](mailto:x@example.com) [c](#top)'
    expect(brokenLinksIn(file, text)).toEqual([])
  })
})

describe('relative links in the Markdown files', () => {
  const files = coveredFiles()

  it('covers the top folder and docs/ with its subfolders', () => {
    const names = files.map(file => relative(ROOT, file).replace(/\\/g, '/'))
    expect(names).toContain('README.md')
    expect(names).toContain('docs/DUAL_NETWORK.md')
    expect(names).toContain('docs/DEPLOY_MAINNET.md')
    expect(names.some(name => name.split('/').length > 2)).toBe(true)
    expect(names.every(name => name.split('/')[0] === 'docs' || !name.includes('/'))).toBe(true)
  })

  it('each point to a file or folder that exists', () => {
    const broken = files.flatMap(file => brokenLinksIn(file, readFileSync(file, 'utf8')))
    const checked = files.reduce(
      (count, file) => count + linksIn(readFileSync(file, 'utf8')).filter(link => !isSkipped(link.url)).length,
      0
    )

    expect(broken, `${broken.length} broken relative link(s):\n  ${broken.join('\n  ')}\n`).toEqual([])
    // Guards against a pattern that silently stops matching anything.
    expect(checked).toBeGreaterThan(100)
  })
})
