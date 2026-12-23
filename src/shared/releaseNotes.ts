/**
 * "What's new" for the update screens (decisions §150). GitHub's release feed carries each release's
 * notes as HTML; here they become plain blocks the interface draws itself, so nothing from the
 * network is ever put into the page as HTML.
 */

export interface NotePart {
  text: string
  bold?: boolean
}
export interface NoteBlock {
  kind: 'heading' | 'text' | 'item'
  parts: NotePart[]
}
/** The notes of one version. */
export interface VersionNotes {
  version: string
  blocks: NoteBlock[]
}

const MAX_BLOCKS = 40
const MAX_VERSIONS = 6
const MAX_HTML = 200_000
const MAX_TEXT = 1500

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] !== '#') return NAMED[name.toLowerCase()] ?? whole
    const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ''
  })
}

/** Every heading, paragraph and list item of the notes, with its bold words; and where the first table stood. */
function blocksOf(html: string): { blocks: Array<NoteBlock & { level: number }>; table: number } {
  let table = -1
  const blocks: Array<NoteBlock & { level: number }> = []
  let open: (NoteBlock & { level: number }) | null = null
  let bold = 0
  let skip = 0
  const close = (): void => {
    if (!open) return
    const parts: NotePart[] = []
    for (const p of open.parts) {
      const last = parts.at(-1)
      if (last && !!last.bold === !!p.bold) last.text += p.text
      else parts.push({ ...p })
    }
    for (const p of parts) p.text = p.text.replace(/\s+/g, ' ')
    if (parts[0]) parts[0].text = parts[0].text.trimStart()
    if (parts.length) parts[parts.length - 1]!.text = parts[parts.length - 1]!.text.trimEnd()
    let left = MAX_TEXT
    const kept: NotePart[] = []
    for (const p of parts) {
      const text = p.text.slice(0, left)
      left -= text.length
      if (text) kept.push({ ...p, text })
    }
    if (kept.length) blocks.push({ ...open, parts: kept })
    open = null
  }
  for (const [, tag, text] of html.slice(0, MAX_HTML).matchAll(/<([^>]*)(?:>|$)|([^<]+)/g)) {
    if (text !== undefined) {
      if (skip) continue
      if (!open && text.trim()) open = { kind: 'text', level: 0, parts: [] }
      open?.parts.push({ text: decode(text), ...(bold > 0 ? { bold: true } : {}) })
      continue
    }
    const m = /^(\/?)([a-z][a-z0-9]*)/i.exec(tag!)
    if (!m) continue
    const end = m[1] === '/'
    const name = m[2]!.toLowerCase()
    if (name === 'strong' || name === 'b') bold = Math.max(0, bold + (end ? -1 : 1))
    else if (name === 'script' || name === 'style' || name === 'table') {
      // Scripts are never text, and the table of files says nothing to somebody updating.
      close()
      if (name === 'table' && table < 0) table = blocks.length
      skip = Math.max(0, skip + (end ? -1 : 1))
    } else if (name === 'br') open?.parts.push({ text: ' ' })
    else if (/^h[1-6]$/.test(name)) {
      close()
      if (!end) open = { kind: 'heading', level: Number(name[1]), parts: [] }
    } else if (name === 'li') {
      close()
      if (!end) open = { kind: 'item', level: 0, parts: [] }
    } else if (name === 'p' || name === 'div' || name === 'ul' || name === 'ol' || name === 'blockquote' || name === 'pre') {
      // A paragraph inside a list item belongs to the item.
      if (name === 'p' && open?.kind === 'item' && !end) continue
      close()
    }
  }
  close()
  return { blocks, table }
}

const plain = (b: NoteBlock): string => b.parts.map((p) => p.text).join('')

/**
 * What a release says is new: the part under "What's new", or without that heading everything before
 * "Download" or the table of files (how to install is no news to a copy that updates itself). Releases
 * up to 0.24.1 have only the table and how to install: nothing is left of them, and they are not shown.
 */
export function readNotes(html: string): NoteBlock[] {
  const { blocks, table } = blocksOf(html)
  const start = blocks.findIndex((b) => b.kind === 'heading' && /^what.?s (new|changed)/i.test(plain(b)))
  const all = start < 0 && table >= 0 ? blocks.slice(0, table) : blocks
  const level = start >= 0 ? all[start]!.level : 0
  const rest = all.slice(start + 1)
  const stop = rest.findIndex((b) => b.kind === 'heading' && (/^(download|install)/i.test(plain(b)) || (start >= 0 && b.level <= level)))
  return (stop >= 0 ? rest.slice(0, stop) : rest)
    // The title ("HonoKit 0.25.0 for Windows") repeats the version already shown.
    .filter((b, i) => !(start < 0 && i === 0 && b.kind === 'heading'))
    .slice(0, MAX_BLOCKS)
    .map(({ kind, parts }) => ({ kind, parts }))
}

/** The updater's notes: one release's HTML, or those of every version since this one, newest first. */
export function notesOf(version: string, notes: string | Array<{ version: string; note: string | null }> | null | undefined): VersionNotes[] {
  const list = typeof notes === 'string' ? [{ version, note: notes }] : (notes ?? [])
  return list
    .slice(0, MAX_VERSIONS)
    .map((n) => ({ version: n.version, blocks: readNotes(n.note ?? '') }))
    .filter((n) => n.blocks.length > 0)
}
