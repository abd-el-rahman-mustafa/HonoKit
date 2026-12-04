/**
 * A TrueType font written from glyph outlines (docs/decisions.md §135): what Word and PowerPoint
 * take as an embedded font. Measured here: both ignore an embedded font with CFF outlines, so every
 * PDF font — TrueType or CFF — is rebuilt as `glyf` outlines, cubic curves made quadratic. Hinting
 * is not kept (Office draws unhinted outlines well at screen and print sizes).
 */

export type PathCommand = { command: 'moveTo' | 'lineTo' | 'quadraticCurveTo' | 'bezierCurveTo' | 'closePath'; args: number[] }

export interface OutlineGlyph {
  /** The outline in font units (y up), as fontkit gives it. */
  commands: PathCommand[]
  /** Advance width in font units. */
  advance: number
}

export interface ArabicRules {
  /** Single substitutions, base glyph → form glyph, by feature. */
  init: Map<number, number>
  medi: Map<number, number>
  fina: Map<number, number>
  /** Ligatures (rlig): the glyphs after the form substitutions → the ligature glyph. */
  ligatures: Array<{ components: number[]; glyph: number }>
  /** Ligatures of marks (ccmp, run first, marks not skipped): two marks the page draws as one glyph. */
  markLigatures: Array<{ components: number[]; glyph: number }>
  /** Combining marks (GDEF class 3). */
  marks: Set<number>
}

/**
 * Mark positioning (GPOS mark to base): each mark glyph its own class (`classes[i]` is class i), and
 * each base glyph's anchor for every class (font units; null: none), the mark's anchor at its origin.
 */
export interface MarkAnchors {
  classes: number[]
  bases: Map<number, Array<[number, number] | null>>
}

/** A pair's room changed (GPOS kern): glyphs in reading order, in font units. */
export interface Kern {
  first: number
  second: number
  value: number
  rtl: boolean
}

export interface TrueTypeInput {
  family: string
  /** Index 0 is .notdef. */
  glyphs: OutlineGlyph[]
  unitsPerEm: number
  /** Unicode → glyph index. */
  cmap: Map<number, number>
  ascent: number
  descent: number
  /** OS/2 fsType as the source font has it (0 when it says nothing). */
  fsType: number
  latin: boolean
  arabic: boolean
  italicAngle: number
  arabicRules?: ArabicRules | null
  markAnchors?: MarkAnchors | null
  kerning?: Kern[]
}

/** Big-endian writer. */
class W {
  private bytes: number[] = []
  u8(v: number): this {
    this.bytes.push(v & 255)
    return this
  }
  u16(v: number): this {
    return this.u8(v >> 8).u8(v)
  }
  i16(v: number): this {
    const n = Math.max(-32768, Math.min(32767, Math.round(v)))
    return this.u16(n < 0 ? n + 0x10000 : n)
  }
  u32(v: number): this {
    return this.u16(Math.floor(v / 0x10000) & 0xffff).u16(v & 0xffff)
  }
  tag(t: string): this {
    for (let i = 0; i < 4; i++) this.u8(t.charCodeAt(i) || 32)
    return this
  }
  raw(b: Uint8Array): this {
    for (const x of b) this.bytes.push(x)
    return this
  }
  zeros(n: number): this {
    for (let i = 0; i < n; i++) this.bytes.push(0)
    return this
  }
  pad4(): this {
    while (this.bytes.length % 4) this.bytes.push(0)
    return this
  }
  get length(): number {
    return this.bytes.length
  }
  done(): Uint8Array {
    return Uint8Array.from(this.bytes)
  }
}

type Pt = { x: number; y: number; on: boolean }

/**
 * A cubic as quadratics: split into k equal pieces, each one quadratic through the midpoint
 * estimate of its control point; k from the cubic's distance from a quadratic, so the outline
 * stays within `tolerance` font units.
 */
function cubicToQuads(p0: [number, number], c1: [number, number], c2: [number, number], p3: [number, number], tolerance: number): Array<[number, number, number, number]> {
  const dx = p3[0] - 3 * c2[0] + 3 * c1[0] - p0[0]
  const dy = p3[1] - 3 * c2[1] + 3 * c1[1] - p0[1]
  const err = (Math.hypot(dx, dy) * Math.sqrt(3)) / 36
  const k = Math.max(1, Math.min(16, Math.ceil(Math.cbrt(err / tolerance))))
  const at = (t: number): [number, number] => {
    const u = 1 - t
    return [u * u * u * p0[0] + 3 * u * u * t * c1[0] + 3 * u * t * t * c2[0] + t * t * t * p3[0], u * u * u * p0[1] + 3 * u * u * t * c1[1] + 3 * u * t * t * c2[1] + t * t * t * p3[1]]
  }
  const d = (t: number): [number, number] => {
    const u = 1 - t
    return [3 * u * u * (c1[0] - p0[0]) + 6 * u * t * (c2[0] - c1[0]) + 3 * t * t * (p3[0] - c2[0]), 3 * u * u * (c1[1] - p0[1]) + 6 * u * t * (c2[1] - c1[1]) + 3 * t * t * (p3[1] - c2[1])]
  }
  const out: Array<[number, number, number, number]> = []
  for (let i = 0; i < k; i++) {
    const t0 = i / k
    const t1 = (i + 1) / k
    const a = at(t0)
    const b = at(t1)
    const h = (t1 - t0) / 3
    const da = d(t0)
    const db = d(t1)
    // The piece's own cubic controls, then the quadratic control as their 3/4 – 1/4 blend.
    const q1: [number, number] = [a[0] + da[0] * h, a[1] + da[1] * h]
    const q2: [number, number] = [b[0] - db[0] * h, b[1] - db[1] * h]
    out.push([(3 * (q1[0] + q2[0]) - (a[0] + b[0])) / 4, (3 * (q1[1] + q2[1]) - (a[1] + b[1])) / 4, b[0], b[1]])
  }
  return out
}

/** The contours of an outline, scaled, as TrueType points; cubic outlines are turned clockwise. */
function contoursOf(commands: PathCommand[], scale: number, cubic: boolean): Pt[][] {
  const contours: Pt[][] = []
  let cur: Pt[] = []
  let x = 0
  let y = 0
  let sx = 0
  let sy = 0
  const close = (): void => {
    if (cur.length > 1) {
      const first = cur[0]!
      const last = cur[cur.length - 1]!
      if (last.on && Math.round(last.x) === Math.round(first.x) && Math.round(last.y) === Math.round(first.y)) cur.pop()
    }
    if (cur.length > 1) contours.push(cubic ? [cur[0]!, ...cur.slice(1).reverse()] : cur)
    cur = []
  }
  for (const c of commands) {
    const a = c.args.map((v) => v * scale)
    if (c.command === 'moveTo') {
      close()
      x = sx = a[0]!
      y = sy = a[1]!
      cur.push({ x, y, on: true })
    } else if (c.command === 'lineTo') {
      x = a[0]!
      y = a[1]!
      cur.push({ x, y, on: true })
    } else if (c.command === 'quadraticCurveTo') {
      cur.push({ x: a[0]!, y: a[1]!, on: false })
      x = a[2]!
      y = a[3]!
      cur.push({ x, y, on: true })
    } else if (c.command === 'bezierCurveTo') {
      for (const [qx, qy, ex, ey] of cubicToQuads([x, y], [a[0]!, a[1]!], [a[2]!, a[3]!], [a[4]!, a[5]!], 0.5)) {
        cur.push({ x: qx, y: qy, on: false })
        cur.push({ x: ex, y: ey, on: true })
      }
      x = a[4]!
      y = a[5]!
    } else if (c.command === 'closePath') {
      close()
      x = sx
      y = sy
    }
  }
  close()
  return contours.map((ct) => ct.map((p) => ({ x: Math.round(p.x), y: Math.round(p.y), on: p.on })))
}

/** One glyph's `glyf` record (simple glyph, every coordinate a 16-bit delta), and its box. */
function glyphRecord(contours: Pt[][]): { data: Uint8Array; box: [number, number, number, number]; points: number } {
  const pts = contours.flat()
  if (!pts.length) return { data: new Uint8Array(0), box: [0, 0, 0, 0], points: 0 }
  const xs = pts.map((p) => p.x)
  const ys = pts.map((p) => p.y)
  const box: [number, number, number, number] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
  const w = new W().i16(contours.length).i16(box[0]).i16(box[1]).i16(box[2]).i16(box[3])
  let end = -1
  for (const c of contours) {
    end += c.length
    w.u16(end)
  }
  w.u16(0)
  for (const p of pts) w.u8(p.on ? 1 : 0)
  let px = 0
  for (const p of pts) {
    w.i16(p.x - px)
    px = p.x
  }
  let py = 0
  for (const p of pts) {
    w.i16(p.y - py)
    py = p.y
  }
  return { data: w.pad4().done(), box, points: pts.length }
}

/**
 * cmap: format 4 in 3,1 (and format 12 in 3,10 when letters lie beyond the BMP). Format 4 has one
 * segment per run of consecutive codes: a delta when their glyphs are consecutive too, else glyph
 * ids listed (one segment per code overflowed the table's 16-bit length past ~8,000 letters).
 */
function cmapTable(map: Map<number, number>): Uint8Array {
  const entries = [...map].filter(([u, g]) => g > 0 && u <= 0x10ffff).sort((a, b) => a[0] - b[0])
  const bmp = entries.filter(([u]) => u < 0xffff)
  const runs: Array<Array<[number, number]>> = []
  for (const e of bmp) {
    const run = runs[runs.length - 1]
    if (run && run[run.length - 1]![0] === e[0] - 1) run.push(e)
    else runs.push([e])
  }
  const glyphIds: number[] = []
  const segs = runs.map((run) => {
    const start = run[0]![0]
    const end = run[run.length - 1]![0]
    if (run.every(([u, g]) => g - u === run[0]![1] - start)) return { start, end, delta: (run[0]![1] - start + 0x10000) % 0x10000, at: -1 }
    const at = glyphIds.length
    glyphIds.push(...run.map(([, g]) => g))
    return { start, end, delta: 0, at }
  })
  segs.push({ start: 0xffff, end: 0xffff, delta: 1, at: -1 })
  const n = segs.length
  const length = 16 + n * 8 + glyphIds.length * 2
  if (length > 0xffff) throw new Error('too many letters for a cmap')
  const f4 = new W()
  const searchRange = 2 ** Math.floor(Math.log2(n)) * 2
  f4.u16(4).u16(length).u16(0).u16(n * 2).u16(searchRange).u16(Math.log2(searchRange / 2)).u16(n * 2 - searchRange)
  for (const s of segs) f4.u16(s.end)
  f4.u16(0)
  for (const s of segs) f4.u16(s.start)
  for (const s of segs) f4.u16(s.delta)
  // idRangeOffset: bytes from this entry to the segment's first glyph id in the array after the table.
  segs.forEach((s, i) => f4.u16(s.at < 0 ? 0 : (n - i) * 2 + s.at * 2))
  for (const g of glyphIds) f4.u16(g)
  const sub4 = f4.done()
  const beyond = entries.some(([u]) => u > 0xffff)
  const out = new W()
  if (!beyond) return out.u16(0).u16(1).u16(3).u16(1).u32(12).raw(sub4).done()
  const f12 = new W().u16(12).u16(0).u32(16 + entries.length * 12).u32(0).u32(entries.length)
  for (const [u, g] of entries) f12.u32(u).u32(u).u32(g)
  return out.u16(0).u16(2).u16(3).u16(1).u32(20).u16(3).u16(10).u32(20 + sub4.length).raw(sub4).raw(f12.done()).done()
}

/** Names for Windows (UTF-16BE) and Mac (Roman, ASCII names only). */
function nameTable(family: string): Uint8Array {
  const ps = family.replace(/[^A-Za-z0-9-]/g, '').slice(0, 63) || 'Font'
  const records: Array<[number, string]> = [
    [1, family],
    [2, 'Regular'],
    [3, `${family};HonoKit`],
    [4, family],
    [5, 'Version 1.0'],
    [6, ps]
  ]
  const mac = /^[\x20-\x7e]*$/.test(family)
  const all: Array<{ platform: number; encoding: number; language: number; id: number; bytes: Uint8Array }> = []
  if (mac) for (const [id, s] of records) all.push({ platform: 1, encoding: 0, language: 0, id, bytes: Uint8Array.from([...s].map((c) => c.charCodeAt(0))) })
  for (const [id, s] of records) {
    const w = new W()
    for (let i = 0; i < s.length; i++) w.u16(s.charCodeAt(i))
    all.push({ platform: 3, encoding: 1, language: 0x409, id, bytes: w.done() })
  }
  const w = new W().u16(0).u16(all.length).u16(6 + all.length * 12)
  let offset = 0
  for (const r of all) {
    w.u16(r.platform).u16(r.encoding).u16(r.language).u16(r.id).u16(r.bytes.length).u16(offset)
    offset += r.bytes.length
  }
  for (const r of all) w.raw(r.bytes)
  return w.done()
}

function coverage(glyphs: number[]): Uint8Array {
  const w = new W().u16(1).u16(glyphs.length)
  for (const g of glyphs) w.u16(g)
  return w.done()
}

/** A lookup table (flag 0) holding one subtable. */
function lookup(type: number, sub: Uint8Array, flag = 0): Uint8Array {
  return new W().u16(type).u16(flag).u16(1).u16(8).raw(sub).done()
}

/** Single substitution, format 2. */
function singleSubst(map: Map<number, number>): Uint8Array {
  const pairs = [...map].sort((a, b) => a[0] - b[0])
  const cov = coverage(pairs.map((p) => p[0]))
  const head = 6 + pairs.length * 2
  const w = new W().u16(2).u16(head).u16(pairs.length)
  for (const [, to] of pairs) w.u16(to)
  return w.raw(cov).done()
}

/** Ligature substitution, format 1. */
function ligatureSubst(ligs: Array<{ components: number[]; glyph: number }>): Uint8Array {
  const byFirst = new Map<number, Array<{ components: number[]; glyph: number }>>()
  for (const l of ligs) byFirst.set(l.components[0]!, [...(byFirst.get(l.components[0]!) ?? []), l])
  const firsts = [...byFirst.keys()].sort((a, b) => a - b)
  const sets = firsts.map((f) => {
    const list = byFirst.get(f)!.sort((a, b) => b.components.length - a.components.length)
    const ligTables = list.map((l) => {
      const w = new W().u16(l.glyph).u16(l.components.length)
      for (const c of l.components.slice(1)) w.u16(c)
      return w.done()
    })
    const w = new W().u16(ligTables.length)
    let off = 2 + ligTables.length * 2
    for (const t of ligTables) {
      w.u16(off)
      off += t.length
    }
    for (const t of ligTables) w.raw(t)
    return w.done()
  })
  const head = 6 + sets.length * 2
  let off = head
  const w = new W().u16(1)
  const setOffsets: number[] = []
  for (const s of sets) {
    setOffsets.push(off)
    off += s.length
  }
  w.u16(off).u16(sets.length)
  for (const o of setOffsets) w.u16(o)
  for (const s of sets) w.raw(s)
  return w.raw(coverage(firsts)).done()
}

/**
 * GSUB for Arabic: init, medi and fina single substitutions, then rlig ligatures (lam-alef), for
 * scripts arab and DFLT. Lookups run in list order, so the ligatures see the joined forms.
 */
function gsubTable(rules: ArabicRules): Uint8Array | null {
  const features: Array<{ tag: string; lookup: Uint8Array }> = []
  if (rules.markLigatures.length) features.push({ tag: 'ccmp', lookup: lookup(4, ligatureSubst(rules.markLigatures)) })
  if (rules.fina.size) features.push({ tag: 'fina', lookup: lookup(1, singleSubst(rules.fina)) })
  if (rules.medi.size) features.push({ tag: 'medi', lookup: lookup(1, singleSubst(rules.medi)) })
  if (rules.init.size) features.push({ tag: 'init', lookup: lookup(1, singleSubst(rules.init)) })
  if (rules.ligatures.length) features.push({ tag: 'rlig', lookup: lookup(4, ligatureSubst(rules.ligatures), rules.marks.size ? 8 : 0) })
  if (!features.length) return null
  // Feature list sorted by tag; lookup i belongs to features[i].
  const order = features.map((f, i) => ({ ...f, index: i })).sort((a, b) => (a.tag < b.tag ? -1 : 1))
  const langSys = new W().u16(0).u16(0xffff).u16(order.length)
  for (let i = 0; i < order.length; i++) langSys.u16(i)
  const ls = langSys.done()
  // ScriptList: arab, DFLT (sorted: DFLT < arab), each with a default LangSys.
  const scriptTable = new W().u16(4).u16(0).raw(ls).done()
  const scriptList = new W().u16(2).tag('DFLT').u16(2 + 2 * 6).tag('arab').u16(2 + 2 * 6 + scriptTable.length).raw(scriptTable).raw(scriptTable).done()
  const featureTables = order.map((f) => new W().u16(0).u16(1).u16(f.index).done())
  const fl = new W().u16(order.length)
  let off = 2 + order.length * 6
  for (const [i, f] of order.entries()) {
    fl.tag(f.tag).u16(off)
    off += featureTables[i]!.length
  }
  for (const t of featureTables) fl.raw(t)
  const featureList = fl.done()
  const ll = new W().u16(features.length)
  let loff = 2 + features.length * 2
  for (const f of features) {
    ll.u16(loff)
    loff += f.lookup.length
  }
  for (const f of features) ll.raw(f.lookup)
  const lookupList = ll.done()
  return new W()
    .u32(0x00010000)
    .u16(10)
    .u16(10 + scriptList.length)
    .u16(10 + scriptList.length + featureList.length)
    .raw(scriptList)
    .raw(featureList)
    .raw(lookupList)
    .done()
}

/**
 * GDEF glyph classes: marks (3), so ligatures skip them; with mark positioning, the letters it
 * places marks on are bases (1). Everything else unclassed.
 */
function gdefTable(marks: Set<number>, bases: number[] = []): Uint8Array | null {
  if (!marks.size) return null
  const classes = new Map<number, number>()
  for (const g of bases) classes.set(g, 1)
  for (const g of marks) classes.set(g, 3)
  const sorted = [...classes].sort((a, b) => a[0] - b[0])
  const classDef = new W().u16(2).u16(sorted.length)
  for (const [g, c] of sorted) classDef.u16(g).u16(g).u16(c)
  return new W().u32(0x00010000).u16(12).u16(0).u16(0).u16(0).raw(classDef.done()).done()
}

/** An anchor point, format 1. */
function anchor(x: number, y: number): Uint8Array {
  return new W().u16(1).i16(x).i16(y).done()
}

/** Mark to base, format 1: each mark its own class, anchored at its origin. */
function markBaseLookup(a: MarkAnchors): Uint8Array | null {
  const bases = [...a.bases.keys()].sort((x, y) => x - y)
  if (!a.classes.length || !bases.length) return null
  const marks = a.classes.map((g, c) => ({ g, c })).sort((x, y) => x.g - y.g)
  const markArray = new W().u16(marks.length)
  const origin = anchor(0, 0)
  const off = 2 + marks.length * 4
  for (const m of marks) markArray.u16(m.c).u16(off)
  markArray.raw(origin)
  // One shared anchor table per distinct point.
  const baseArray = new W().u16(bases.length)
  const points = new Map<string, number>()
  const tables: Uint8Array[] = []
  let at = 2 + bases.length * a.classes.length * 2
  const offsets = bases.map((b) =>
    a.bases.get(b)!.map((p) => {
      if (!p) return 0
      const k = `${p[0]},${p[1]}`
      if (!points.has(k)) {
        points.set(k, at)
        const t = anchor(p[0], p[1])
        tables.push(t)
        at += t.length
      }
      return points.get(k)!
    })
  )
  if (at > 0xffff) return null
  for (const row of offsets) for (const o of row) baseArray.u16(o)
  for (const t of tables) baseArray.raw(t)
  const markCov = coverage(marks.map((m) => m.g))
  const baseCov = coverage(bases)
  const ma = markArray.done()
  const ba = baseArray.done()
  const head = 12
  const sub = new W()
    .u16(1)
    .u16(head)
    .u16(head + markCov.length)
    .u16(a.classes.length)
    .u16(head + markCov.length + baseCov.length)
    .u16(head + markCov.length + baseCov.length + ma.length)
    .raw(markCov)
    .raw(baseCov)
    .raw(ma)
    .raw(ba)
    .done()
  return sub.length > 0xffff ? null : lookup(4, sub)
}

/**
 * Pair adjustment, format 1, marks skipped: each pair's room changed by `value` (font units, less
 * than nothing tightens). The change goes on the advance of the glyph on the left, the one whose
 * advance spans the room between the two: the first in reading order left to right, the second
 * right to left (Office and HarfBuzz both put a right-to-left glyph's advance on its left side).
 */
function pairLookup(pairs: Kern[], rtl: boolean): Uint8Array | null {
  const list = pairs.filter((k) => k.rtl === rtl)
  if (!list.length) return null
  const byFirst = new Map<number, Kern[]>()
  for (const k of list) byFirst.set(k.first, [...(byFirst.get(k.first) ?? []), k])
  const firsts = [...byFirst.keys()].sort((x, y) => x - y)
  const sets = firsts.map((f) => {
    const rows = byFirst.get(f)!.sort((x, y) => x.second - y.second)
    const w = new W().u16(rows.length)
    for (const r of rows) w.u16(r.second).i16(r.value)
    return w.done()
  })
  const head = 10 + firsts.length * 2
  const w = new W().u16(1)
  const cov = coverage(firsts)
  let off = head + cov.length
  w.u16(head).u16(rtl ? 0 : 4).u16(rtl ? 4 : 0).u16(firsts.length)
  for (const s of sets) {
    w.u16(off)
    off += s.length
  }
  if (off > 0xffff) return null
  w.raw(cov)
  for (const s of sets) w.raw(s)
  return lookup(2, w.done(), 8)
}

/** GPOS for scripts DFLT and arab: its features (sorted by tag), each with its lookups. */
function gposTable(features: Array<{ tag: string; lookups: Uint8Array[] }>): Uint8Array | null {
  const used = features.filter((f) => f.lookups.length).sort((x, y) => (x.tag < y.tag ? -1 : 1))
  if (!used.length) return null
  const langSys = new W().u16(0).u16(0xffff).u16(used.length)
  for (let i = 0; i < used.length; i++) langSys.u16(i)
  const ls = langSys.done()
  const scriptTable = new W().u16(4).u16(0).raw(ls).done()
  const scriptList = new W().u16(2).tag('DFLT').u16(2 + 2 * 6).tag('arab').u16(2 + 2 * 6 + scriptTable.length).raw(scriptTable).raw(scriptTable).done()
  const all: Uint8Array[] = []
  const featureTables = used.map((f) => {
    const w = new W().u16(0).u16(f.lookups.length)
    for (const l of f.lookups) {
      w.u16(all.length)
      all.push(l)
    }
    return w.done()
  })
  const fl = new W().u16(used.length)
  let off = 2 + used.length * 6
  for (const [i, f] of used.entries()) {
    fl.tag(f.tag).u16(off)
    off += featureTables[i]!.length
  }
  for (const t of featureTables) fl.raw(t)
  const featureList = fl.done()
  const ll = new W().u16(all.length)
  let loff = 2 + all.length * 2
  for (const l of all) {
    ll.u16(loff)
    loff += l.length
  }
  for (const l of all) ll.raw(l)
  const lookupList = ll.done()
  return new W()
    .u32(0x00010000)
    .u16(10)
    .u16(10 + scriptList.length)
    .u16(10 + scriptList.length + featureList.length)
    .raw(scriptList)
    .raw(featureList)
    .raw(lookupList)
    .done()
}

function os2Table(o: TrueTypeInput, avgWidth: number, winAscent: number, winDescent: number, first: number, last: number): Uint8Array {
  // Unicode ranges: Basic Latin (0), Latin-1 (1), Arabic (13), Arabic Presentation Forms-A (63), -B (67).
  let r1 = 0
  let r2 = 0
  let r3 = 0
  if (o.latin) r1 |= 0b11
  if (o.arabic) {
    r1 |= 1 << 13
    r2 |= 1 << 31
    r3 |= 1 << 3
  }
  // Code pages: 1252 Latin 1 (bit 0), 1256 Arabic (bit 6).
  const cp = (o.latin || !o.arabic ? 1 : 0) | (o.arabic ? 1 << 6 : 0)
  return new W()
    .u16(4)
    .i16(avgWidth)
    .u16(400)
    .u16(5)
    .u16(o.fsType & 0x030e)
    .i16(650)
    .i16(600)
    .i16(0)
    .i16(75)
    .i16(650)
    .i16(600)
    .i16(0)
    .i16(350)
    .i16(50)
    .i16(250)
    .i16(0)
    .zeros(10)
    .u32(r1 >>> 0)
    .u32(r2 >>> 0)
    .u32(r3 >>> 0)
    .u32(0)
    .tag('HONO')
    .u16(0x40)
    .u16(Math.min(first, 0xffff))
    .u16(Math.min(last, 0xffff))
    .i16(o.ascent > 0 ? o.ascent : winAscent)
    .i16(o.descent < 0 ? o.descent : -winDescent)
    .i16(0)
    .u16(winAscent)
    .u16(winDescent)
    .u32(cp >>> 0)
    .u32(0)
    .i16(Math.round((o.ascent > 0 ? o.ascent : winAscent) * 0.5))
    .i16(Math.round((o.ascent > 0 ? o.ascent : winAscent) * 0.7))
    .u16(0)
    .u16(32)
    .u16(0)
    .done()
}

function checksum(d: Uint8Array): number {
  let s = 0
  for (let i = 0; i < d.length; i += 4) s = (s + (((d[i] ?? 0) << 24) | ((d[i + 1] ?? 0) << 16) | ((d[i + 2] ?? 0) << 8) | (d[i + 3] ?? 0))) >>> 0
  return s
}

/** The font as a TrueType file. */
export function writeTrueType(o: TrueTypeInput, cubic: boolean[]): Uint8Array {
  const upem = o.unitsPerEm
  const records = o.glyphs.map((g, i) => glyphRecord(contoursOf(g.commands, 1, cubic[i] ?? false)))
  const glyf = new W()
  const loca = new W()
  for (const r of records) {
    loca.u32(glyf.length)
    glyf.raw(r.data)
  }
  loca.u32(glyf.length)
  const boxes = records.filter((r) => r.points > 0).map((r) => r.box)
  const xMin = boxes.length ? Math.min(...boxes.map((b) => b[0])) : 0
  const yMin = boxes.length ? Math.min(...boxes.map((b) => b[1])) : 0
  const xMax = boxes.length ? Math.max(...boxes.map((b) => b[2])) : 0
  const yMax = boxes.length ? Math.max(...boxes.map((b) => b[3])) : 0
  const advances = o.glyphs.map((g) => Math.max(0, Math.round(g.advance)))
  const maxPoints = Math.max(0, ...records.map((r) => r.points))
  const maxContours = Math.max(0, ...o.glyphs.map((_, i) => (records[i]!.points ? new DataView(records[i]!.data.buffer).getInt16(0) : 0)))
  const head = new W()
    .u32(0x00010000)
    .u32(0x00010000)
    .u32(0)
    .u32(0x5f0f3cf5)
    .u16(0x000b)
    .u16(upem)
    .zeros(16)
    .i16(xMin)
    .i16(yMin)
    .i16(xMax)
    .i16(yMax)
    .u16(0)
    .u16(8)
    .i16(2)
    .i16(1)
    .i16(0)
    .done()
  const winAscent = Math.max(o.ascent, yMax, 0)
  const winDescent = Math.max(-o.descent, -yMin, 0)
  // The line's height from the outlines too: a PDF's font descriptor may say Ascent 0 (Whitney-Medium).
  const hhea = new W()
    .u32(0x00010000)
    .i16(winAscent)
    .i16(-winDescent)
    .i16(0)
    .u16(Math.max(0, ...advances))
    .i16(xMin)
    .i16(0)
    .i16(xMax)
    .i16(1)
    .i16(0)
    .i16(0)
    .zeros(8)
    .i16(0)
    .u16(advances.length)
    .done()
  const hmtx = new W()
  advances.forEach((a, i) => hmtx.u16(a).i16(records[i]!.points ? records[i]!.box[0] : 0))
  const maxp = new W().u32(0x00010000).u16(o.glyphs.length).u16(maxPoints).u16(maxContours).u16(0).u16(0).u16(2).u16(0).u16(0).u16(0).u16(0).u16(0).u16(0).u16(0).u16(0).done()
  const post = new W()
    .u32(0x00030000)
    .u32(Math.round(o.italicAngle * 0x10000) >>> 0)
    .i16(-Math.round(upem * 0.1))
    .i16(Math.round(upem * 0.05))
    .u32(0)
    .zeros(16)
    .done()
  const codes = [...o.cmap.keys()]
  const visible = advances.filter((a) => a > 0)
  const avg = visible.length ? Math.round(visible.reduce((a, b) => a + b, 0) / visible.length) : Math.round(upem / 2)
  const tables = new Map<string, Uint8Array>([
    ['OS/2', os2Table(o, avg, winAscent, winDescent, codes.length ? Math.min(...codes) : 32, codes.length ? Math.max(...codes) : 32)],
    ['cmap', cmapTable(o.cmap)],
    ['glyf', glyf.done()],
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx.done()],
    ['loca', loca.done()],
    ['maxp', maxp],
    ['name', nameTable(o.family)],
    ['post', post]
  ])
  const gsub = o.arabicRules ? gsubTable(o.arabicRules) : null
  if (gsub) tables.set('GSUB', gsub)
  const markLookup = o.arabicRules && o.markAnchors ? markBaseLookup(o.markAnchors) : null
  const kerns = o.arabicRules ? [pairLookup(o.kerning ?? [], true), pairLookup(o.kerning ?? [], false)].filter((l): l is Uint8Array => !!l) : []
  const gpos = gposTable([
    { tag: 'kern', lookups: kerns },
    { tag: 'mark', lookups: markLookup ? [markLookup] : [] }
  ])
  if (gpos) tables.set('GPOS', gpos)
  const gdef = o.arabicRules ? gdefTable(o.arabicRules.marks, markLookup ? [...o.markAnchors!.bases.keys()] : []) : null
  if (gdef) tables.set('GDEF', gdef)
  // The sfnt: directory then tables, each on four bytes; head's checksum adjustment last.
  const tags = [...tables.keys()].sort()
  const n = tags.length
  const sel = Math.floor(Math.log2(n))
  const out = new W().u32(0x00010000).u16(n).u16(2 ** sel * 16).u16(sel).u16(n * 16 - 2 ** sel * 16)
  let offset = 12 + n * 16
  const placed: Array<{ tag: string; offset: number }> = []
  for (const tag of tags) {
    const d = tables.get(tag)!
    out.tag(tag).u32(checksum(d)).u32(offset).u32(d.length)
    placed.push({ tag, offset })
    offset += (d.length + 3) & ~3
  }
  for (const tag of tags) out.raw(tables.get(tag)!).pad4()
  const bytes = out.done()
  const headAt = placed.find((p) => p.tag === 'head')!.offset
  const adjust = (0xb1b0afba - checksum(bytes)) >>> 0
  new DataView(bytes.buffer).setUint32(headAt + 8, adjust)
  return bytes
}

/** Uncompressed Embedded OpenType (version 0x00020001) around a TrueType font: PowerPoint's .fntdata (measured: it ignores 0x00020002). */
export function eotOf(font: Uint8Array, family: string, fsType: number): Uint8Array {
  const le = (n: number, size: number): number[] => Array.from({ length: size }, (_, i) => (n >>> (8 * i)) & 255)
  const utf16 = (s: string): number[] => [...s].flatMap((c) => le(c.charCodeAt(0), 2))
  const str = (s: string): number[] => [...le(0, 2), ...le(s.length * 2, 2), ...utf16(s)]
  const head = [
    ...le(font.length, 4),
    ...le(0x00020001, 4),
    ...le(0, 4),
    ...new Array<number>(10).fill(0),
    1,
    0,
    ...le(400, 4),
    ...le(fsType & 0x030e, 2),
    ...le(0x504c, 2),
    ...new Array<number>(16 + 8 + 4 + 16).fill(0),
    ...str(family),
    ...str('Regular'),
    ...str('Version 1.0'),
    ...str(family),
    ...str('')
  ]
  const size = 4 + head.length + font.length
  const out = new Uint8Array(size)
  out.set(le(size, 4), 0)
  out.set(head, 4)
  out.set(font, 4 + head.length)
  return out
}
