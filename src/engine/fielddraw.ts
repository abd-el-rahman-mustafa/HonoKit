import { PDFDocument, rgb, type PDFPage } from 'pdf-lib'
import { autoFieldSize } from '@shared/fieldText'
import { detectDirection } from './bidi'
import { free, mupdf, openPdf, type PdfDoc } from './mupdf'
import { defaultFieldText } from './passwordfields'
import { contentOf, drawLine, FontSet, measureLine } from './stamp'
import { hardLines } from './rows'
import { isIdentity, turnMatrix } from './upright'

/**
 * How a form field looks: its appearance (/AP) made from its value. Texts, drop-downs and lists are
 * drawn by us — MuPDF's own drawing cannot shape Arabic (tested: nothing shows) — with the field's
 * size, colour and alignment, and wrapping for a multi-line field.
 */

/** The field's default appearance ("/Helv 12 Tf 0 g"). */
export function daOfObject(widget: mupdf.PDFObject): string {
  try {
    const obj = widget.getInheritable('DA')
    return obj.isString() ? obj.asString() : ''
  } catch {
    return ''
  }
}

/** Font size and colour from a default appearance; 0 = fit. */
function appearanceOf(da: string): { size: number; colour: string } {
  const size = Number(/([\d.]+)\s+Tf/.exec(da)?.[1] ?? 0)
  const rgbMatch = /([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+rg/.exec(da)
  const grey = /([\d.]+)\s+g\b/.exec(da)
  const c = rgbMatch ? [Number(rgbMatch[1]), Number(rgbMatch[2]), Number(rgbMatch[3])] : grey ? [Number(grey[1]), Number(grey[1]), Number(grey[1])] : [0, 0, 0]
  return { size, colour: `#${c.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0')).join('')}` }
}

/** A field flag (/Ff, inherited from the field). */
export function fieldFlags(obj: mupdf.PDFObject): number {
  try {
    const ff = obj.getInheritable('Ff')
    return ff.isNumber() ? ff.asNumber() : 0
  } catch {
    return 0
  }
}

const FF_MULTILINE = 1 << 12
export const FF_PASSWORD = 1 << 13

type Colour = [number, number, number]

/** The widget's own box, turned upright, with its frame: background, border (/MK) and border width (/BS). */
interface Shape {
  width: number
  height: number
  /** Quarter turns of the box in /Rect (/MK /R: fields on a turned page, as Acrobat makes them). */
  turn: number
  background: Colour | null
  border: Colour | null
  borderWidth: number
}

function shapeOf(widget: mupdf.PDFObject): Shape {
  const rect = widget.get('Rect')
  const [x0, y0, x1, y1] = [0, 1, 2, 3].map((i) => rect.get(i).asNumber())
  const mk = widget.get('MK')
  const turn = mk.isDictionary() && mk.get('R').isNumber() ? mk.get('R').asNumber() : 0
  const sideways = Math.abs(Math.round(turn / 90)) % 2 === 1
  const colourOf = (key: string): Colour | null => {
    const a = mk.isDictionary() ? mk.get(key) : null
    if (!a || !a.isArray() || a.length === 0) return null
    const v = Array.from({ length: a.length }, (_, i) => a.get(i).asNumber())
    return v.length === 1 ? [v[0]!, v[0]!, v[0]!] : v.length === 3 ? [v[0]!, v[1]!, v[2]!] : v.length === 4 ? [1 - Math.min(1, v[0]! + v[3]!), 1 - Math.min(1, v[1]! + v[3]!), 1 - Math.min(1, v[2]! + v[3]!)] : null
  }
  const bs = widget.get('BS')
  return {
    width: Math.abs(sideways ? y1! - y0! : x1! - x0!),
    height: Math.abs(sideways ? x1! - x0! : y1! - y0!),
    turn,
    background: colourOf('BG'),
    border: colourOf('BC'),
    borderWidth: bs.isDictionary() && bs.get('W').isNumber() ? bs.get('W').asNumber() : 1
  }
}

/** The dictionary of an appearance stream: the widget's upright box, turned into /Rect by its /Matrix. */
function formOf(doc: PdfDoc, shape: Shape): mupdf.PDFObject {
  const form = doc.newDictionary()
  form.put('Type', doc.newName('XObject'))
  form.put('Subtype', doc.newName('Form'))
  const bbox = doc.newArray()
  for (const v of [0, 0, shape.width, shape.height]) bbox.push(v)
  form.put('BBox', bbox)
  const matrix = turnMatrix(shape.turn)
  if (!isIdentity(matrix)) {
    const m = doc.newArray()
    for (const v of matrix) m.push(v)
    form.put('Matrix', m)
  }
  return form
}

/** Where a field's words are drawn: the upright box with its frame, and the room left inside it. */
interface Sheet extends Shape {
  page: PDFPage
  fonts: FontSet
  /** The size the field asks for (0: fit) and its colour. */
  asked: number
  colour: string
  pad: number
}

async function drawWidget(doc: PdfDoc, widget: mupdf.PDFObject, da: string, paint: (sheet: Sheet) => Promise<void>): Promise<void> {
  const shape = shapeOf(widget)
  const { width, height, background, border, borderWidth } = shape
  const pdf = await PDFDocument.create()
  const page = pdf.addPage([width, height])
  const { size: asked, colour } = appearanceOf(da)
  if (background) page.drawRectangle({ x: 0, y: 0, width, height, color: rgb(...background) })
  if (border && borderWidth > 0) page.drawRectangle({ x: borderWidth / 2, y: borderWidth / 2, width: width - borderWidth, height: height - borderWidth, borderColor: rgb(...border), borderWidth })
  await paint({ ...shape, page, fonts: new FontSet(pdf), asked, colour, pad: 2 + (border ? borderWidth : 0) })
  const overlay = openPdf(new Uint8Array(await pdf.save()))
  try {
    const source = overlay.findPage(0)
    const form = formOf(doc, shape)
    form.put('Resources', doc.newGraftMap().graftObject(source.get('Resources')))
    const ap = doc.newDictionary()
    ap.put('N', doc.addStream(contentOf(source), form))
    widget.put('AP', ap)
  } finally {
    free(overlay)
  }
}

/** The field's alignment (/Q), or the side its words start from: 0 left, 0.5 middle, 1 right. */
function alignmentOf(widget: mupdf.PDFObject, value: string): number {
  const q = widget.getInheritable('Q')
  return q.isNumber() ? ([0, 0.5, 1][q.asNumber()] ?? 0) : detectDirection(value) === 'rtl' ? 1 : 0
}

/** Draws a text field's value as its appearance: shaped, aligned as the field says (or by its direction), wrapped if multi-line. */
export async function drawTextField(doc: PdfDoc, widget: mupdf.PDFObject, value: string, da: string, centred = false): Promise<void> {
  // A password field shows bullets, never the characters (F1).
  if (fieldFlags(widget) & FF_PASSWORD) value = '•'.repeat([...value].length)
  await drawWidget(doc, widget, da, async ({ page, fonts, width, height, asked, colour, pad }) => {
    const multiline = (fieldFlags(widget) & FF_MULTILINE) !== 0
    // A size the field cannot hold (some tools write one fitted to the empty box) counts as "fit".
    const fits = asked > 0 && (multiline ? asked * 2.4 <= height : asked <= height * 0.9)
    let size = fits ? asked : autoFieldSize(height, multiline)
    const align = centred ? 0.5 : alignmentOf(widget, value)
    const lines: string[] = []
    if (multiline) {
      for (const paragraph of hardLines(value)) {
        let line = ''
        for (const word of paragraph.split(/\s+/).filter(Boolean)) {
          const next = line ? `${line} ${word}` : word
          if (line && (await measureLine(fonts, next, size, false)).width > width - 2 * pad) {
            lines.push(line)
            line = word
          } else line = next
        }
        lines.push(line)
      }
    } else {
      lines.push(value)
      // A single line too long for the field shrinks to fit, as Acrobat's auto size does.
      const needed = (await measureLine(fonts, value, size, false)).width
      if (!fits && needed > width - 2 * pad) size = Math.max(4, size * ((width - 2 * pad) / needed))
    }
    for (const [i, line] of lines.entries()) {
      const baseline = multiline ? height - pad - size * (i * 1.2 + 0.9) : (height - size * 0.7) / 2
      const x = align === 0 ? pad : align === 1 ? width - pad : width / 2
      await drawLine(fonts, page, line, { x, y: baseline, alignX: align, centreY: false }, { size, bold: false, colour, opacity: 1, rotation: 0 })
    }
  })
}

// --- drop-downs and lists -----------------------------------------------------------------------

/** One choice of a drop-down or list: what the file keeps for it and what the person reads. */
export interface Choice {
  code: string
  label: string
}

const textOf = (o: mupdf.PDFObject): string => (o.isString() ? o.asString() : o.isName() ? o.asName() : '')

/** The choices of a field (/Opt): plain words, or pairs of a value and its label. */
export function choicesOf(widget: mupdf.PDFObject): Choice[] {
  const opt = widget.getInheritable('Opt')
  if (!opt.isArray()) return []
  return Array.from({ length: opt.length }, (_, i) => {
    const o = opt.get(i)
    return o.isArray() ? { code: textOf(o.get(0)), label: textOf(o.get(o.length > 1 ? 1 : 0)) } : { code: textOf(o), label: textOf(o) }
  })
}

/**
 * Which choices are taken, by position, and the words of a value that is none of them (typed into
 * an editable drop-down). The value counts; /I only tells apart choices that share one value. A
 * label standing where its value belongs is understood too.
 */
export function chosenOf(widget: mupdf.PDFObject, choices: Choice[]): { positions: number[]; typed: string } {
  const v = widget.getInheritable('V')
  const values = v.isArray() ? Array.from({ length: v.length }, (_, i) => textOf(v.get(i))) : v.isNull() ? [] : [textOf(v)]
  const i = widget.getInheritable('I')
  const said = i.isArray() ? Array.from({ length: i.length }, (_, k) => i.get(k).asNumber()) : []
  const positions: number[] = []
  let typed = ''
  for (const value of values) {
    const free = (k: number): boolean => !positions.includes(k)
    const at = [said.find((k) => choices[k]?.code === value && free(k)), choices.findIndex((c, k) => c.code === value && free(k)), choices.findIndex((c, k) => c.label === value && free(k))].find((k) => k !== undefined && k >= 0)
    if (at !== undefined) positions.push(at)
    else if (value) typed = value
  }
  return { positions, typed }
}

/** The words a drop-down or list shows as its value. */
export function choiceText(widget: mupdf.PDFObject, choices = choicesOf(widget)): string {
  const { positions, typed } = chosenOf(widget, choices)
  return positions.length > 0 ? positions.map((k) => choices[k]!.label).join(', ') : typed
}

/** Acrobat's colour behind the chosen lines of a list. */
const CHOSEN = rgb(0.6, 0.757, 0.855)

/** Draws a list box: its lines from the first one shown (/TI), the chosen ones marked. */
async function drawListBox(doc: PdfDoc, widget: mupdf.PDFObject, da: string): Promise<void> {
  const choices = choicesOf(widget)
  const { positions } = chosenOf(widget, choices)
  await drawWidget(doc, widget, da, async ({ page, fonts, width, height, asked, colour, pad }) => {
    const size = asked > 0 && asked <= height * 0.9 ? asked : Math.min(12, autoFieldSize(height, false))
    const row = size * 1.2
    const shown = Math.max(1, Math.floor((height - 2 * pad + 0.01) / row))
    const ti = widget.getInheritable('TI')
    let top = ti.isNumber() ? Math.min(Math.max(0, ti.asNumber()), Math.max(0, choices.length - 1)) : 0
    const first = positions.length > 0 ? Math.min(...positions) : top
    if (first < top || first >= top + shown) top = Math.max(0, first - shown + 1)
    for (const [k, choice] of choices.slice(top, top + shown).entries()) {
      const bottom = height - pad - row * (k + 1)
      if (positions.includes(top + k)) page.drawRectangle({ x: pad - 1, y: bottom, width: width - 2 * pad + 2, height: row, color: CHOSEN })
      const align = alignmentOf(widget, choice.label)
      await drawLine(fonts, page, choice.label, { x: align === 0 ? pad : align === 1 ? width - pad : width / 2, y: bottom + size * 0.28, alignX: align, centreY: false }, { size, bold: false, colour, opacity: 1, rotation: 0 })
    }
  })
}

/** Draws a drop-down (its value) or a list box (its lines) from what the field holds. */
export async function drawChoiceField(doc: PdfDoc, widget: mupdf.PDFObject, list: boolean, da: string): Promise<void> {
  if (list) await drawListBox(doc, widget, da)
  else await drawTextField(doc, widget, choiceText(widget), da)
}

// --- buttons --------------------------------------------------------------------------------------

/** The marks a tick box or radio button can carry (/MK /CA, a ZapfDingbats letter): width and middle in thousandths. */
const MARKS: Record<string, [width: number, middle: number]> = { '4': [846, 346], l: [791, 346], '8': [760, 346], u: [788, 346], n: [761, 346], H: [816, 346] }

/** A tick box or radio button in one state: its frame, and its mark when it is on. */
function buttonState(doc: PdfDoc, widget: mupdf.PDFObject, radio: boolean, on: boolean, da: string): mupdf.PDFObject {
  const shape = shapeOf(widget)
  const { width: w, height: h, background, border, borderWidth: b } = shape
  const n = (v: number): string => String(+v.toFixed(3))
  const mk = widget.get('MK')
  const asked = mk.isDictionary() ? textOf(mk.get('CA')) : ''
  const mark = MARKS[asked] ? asked : radio ? 'l' : '4'
  const outline = (inset: number): string => {
    if (!radio || mark !== 'l') return `${n(inset)} ${n(inset)} ${n(w - 2 * inset)} ${n(h - 2 * inset)} re`
    const r = Math.max(0, Math.min(w, h) / 2 - inset)
    const [x, y, c] = [w / 2, h / 2, r * 0.5523]
    return `${n(x + r)} ${n(y)} m ${n(x + r)} ${n(y + c)} ${n(x + c)} ${n(y + r)} ${n(x)} ${n(y + r)} c ${n(x - c)} ${n(y + r)} ${n(x - r)} ${n(y + c)} ${n(x - r)} ${n(y)} c ${n(x - r)} ${n(y - c)} ${n(x - c)} ${n(y - r)} ${n(x)} ${n(y - r)} c ${n(x + c)} ${n(y - r)} ${n(x + r)} ${n(y - c)} ${n(x + r)} ${n(y)} c h`
  }
  let content = ''
  if (background) content += `q ${background.map(n).join(' ')} rg ${outline(0)} f Q\n`
  if (border && b > 0) content += `q ${border.map(n).join(' ')} RG ${n(b)} w ${outline(b / 2)} S Q\n`
  const resources = doc.newDictionary()
  if (on) {
    const { size: given, colour } = appearanceOf(da)
    const room = Math.max(1, Math.min(w, h) - 2 * (border ? b : 0))
    const size = given > 0 && given <= room * 1.3 ? given : room * (radio && mark === 'l' ? 0.6 : 0.95)
    const [wide, middle] = MARKS[mark]!
    const ink = [1, 3, 5].map((i) => n(parseInt(colour.slice(i, i + 2), 16) / 255)).join(' ')
    content += `q BT ${ink} rg /ZaDb ${n(size)} Tf ${n((w - (wide / 1000) * size) / 2)} ${n(h / 2 - (middle / 1000) * size)} Td (${mark}) Tj ET Q\n`
    const font = doc.newDictionary()
    font.put('Type', doc.newName('Font'))
    font.put('Subtype', doc.newName('Type1'))
    font.put('BaseFont', doc.newName('ZapfDingbats'))
    const fonts = doc.newDictionary()
    fonts.put('ZaDb', doc.addObject(font))
    resources.put('Font', fonts)
  }
  const form = formOf(doc, shape)
  form.put('Resources', resources)
  return doc.addStream(content, form)
}

/** Settles a tick box or radio button on the state its field says, drawn; false when that cannot be told. */
function settleButton(doc: PdfDoc, widget: mupdf.PDFObject, radio: boolean): boolean {
  const v = widget.getInheritable('V')
  const value = v.isName() ? v.asName() : ''
  const as = widget.get('AS').isName() ? widget.get('AS').asName() : ''
  const ap = widget.get('AP')
  const states = ap.isDictionary() ? ap.get('N') : null
  if (states?.isStream()) return true
  const names: string[] = []
  if (states?.isDictionary()) states.forEach((_s, name) => String(name) !== 'Off' && void names.push(String(name)))
  // The other buttons of the same field share its value; a box alone whose value names no state of it keeps its own.
  const siblings = widget.get('Parent').isDictionary() && widget.get('T').isNull() ? widget.get('Parent').get('Kids').length : 1
  if (names.length > 0) {
    const state = names.includes(value) ? value : value === 'Off' || (value && siblings > 1) || !as ? 'Off' : as
    if (state !== as) widget.put('AS', doc.newName(state))
    if (state !== 'Off' && isBlank(states!.get(state))) states!.put(state, buttonState(doc, widget, radio, true, daOfObject(widget)))
    return true
  }
  // Not drawn at all. Which state is the "on" of a radio button is then known only from the one that is on.
  const isOn = as ? as !== 'Off' : value !== '' && value !== 'Off'
  if (isOn && !as && siblings > 1) return false
  const { background, border } = shapeOf(widget)
  if (!isOn && !background && !border) return true
  if (!isOn && radio) return false
  const name = isOn ? as || value : 'Yes'
  const drawn = doc.newDictionary()
  drawn.put(name, buttonState(doc, widget, radio, true, daOfObject(widget)))
  drawn.put('Off', buttonState(doc, widget, radio, false, daOfObject(widget)))
  const fresh = doc.newDictionary()
  fresh.put('N', drawn)
  widget.put('AP', fresh)
  widget.put('AS', doc.newName(isOn ? name : 'Off'))
  return true
}

// --- fields whose drawing is left to the reader (/NeedAppearances) ---------------------------------

/** True when an appearance paints nothing: missing, or an empty frame ("/Tx BMC EMC"). */
function isBlank(stream: mupdf.PDFObject): boolean {
  if (!stream.isStream()) return true
  const data = stream.readStream()
  try {
    return !/(?:^|[\s\])>])(?:Tj|TJ|'|"|f\*?|F|B\*?|b\*?|S|s|sh|Do|EI)(?=\s|$)/.test(data.asString())
  } finally {
    free(data)
  }
}

const plain = (text: string): string => text.normalize('NFKC').replace(/\s+/g, '')
/** The digits that carry a number's value: "1,234.50 AED" and "1234.5" give the same. */
const digits = (text: string): string => text.normalize('NFKC').replace(/\D+/g, '').replace(/^0+|0+$/g, '')

/** Whether the field's own drawing already shows `value`. The page must be loaded without /NeedAppearances. */
function shows(w: mupdf.PDFWidget, value: string): boolean {
  const ap = w.getObject().get('AP')
  const drawing = ap.isDictionary() ? ap.get('N') : null
  if (!drawing || isBlank(drawing)) {
    // An empty field without a frame looks the same drawn or not.
    const { background, border } = shapeOf(w.getObject())
    return plain(value) === '' && !background && !border
  }
  const list = w.toDisplayList()
  const text = list.toStructuredText('')
  try {
    const drawn = text.asText()
    if (plain(drawn) === plain(value)) return true
    // A field with a format of its own (1234.5 as "1,234.50 AED") keeps it.
    const aa = w.getObject().getInheritable('AA')
    return aa.isDictionary() && !aa.get('F').isNull() && digits(drawn) !== '' && digits(drawn) === digits(value)
  } finally {
    free(text, list)
  }
}

/** Draws one field from its current value where its own drawing is missing or shows something else. */
async function refresh(doc: PdfDoc, w: mupdf.PDFWidget): Promise<boolean> {
  const obj = w.getObject()
  const da = daOfObject(obj)
  const type = w.getFieldType()
  if (type === 'signature') return true
  if (type === 'checkbox' || type === 'radiobutton') return settleButton(doc, obj, type === 'radiobutton')
  if (type === 'button') {
    const ap = obj.get('AP')
    if (ap.isDictionary() && !isBlank(ap.get('N'))) return true
    const mk = obj.get('MK')
    if (!mk.isDictionary()) return true
    if (!mk.get('I').isNull()) return false
    await drawTextField(doc, obj, textOf(mk.get('CA')), da, true)
    return true
  }
  if (type === 'listbox' || type === 'combobox') {
    if (type === 'listbox' || !shows(w, choiceText(obj))) await drawChoiceField(doc, obj, type === 'listbox', da)
    return true
  }
  if (type !== 'text') return false
  const secret = (fieldFlags(obj) & FF_PASSWORD) !== 0
  // The file will hold a password field's default only (§99), so that is what it shows.
  const value = secret ? (defaultFieldText(obj) ?? '') : w.getValue()
  if (shows(w, secret ? '•'.repeat([...value].length) : value)) return true
  // MuPDF draws Western letters itself, spaced one per box where the field says so, and many times
  // quicker than we do: a form can have hundreds of fields to draw at once.
  if (!secret && /^[\s\x20-\x7e\xa0-\xff]*$/.test(value)) {
    w.setTextValue(value)
    w.update()
    if (da && obj.get('DA').isString()) obj.put('DA', doc.newString(da))
  } else await drawTextField(doc, obj, value, da)
  return true
}

/**
 * Takes /NeedAppearances off the form. With it, readers draw every field from its value whatever
 * the file has for it; without it they show the file's own drawings, and a field whose drawing was
 * missing or old went blank or showed an old value once another one was filled in. So every field
 * is drawn first (`done`: those that just were), and when one cannot be the flag stays (§159).
 */
export async function drawAllFields(doc: PdfDoc, done: Set<number>): Promise<void> {
  const form = doc.getTrailer().get('Root').get('AcroForm')
  if (!form.isDictionary()) return
  const flag = form.get('NeedAppearances')
  const needed = flag.isBoolean() && flag.asBoolean()
  // Off while looking: with it on, MuPDF shows its own drawing instead of the file's.
  form.delete('NeedAppearances')
  if (!needed) return
  let all = true
  for (let p = 0; p < doc.countPages(); p++) {
    const page = doc.loadPage(p) as mupdf.PDFPage
    try {
      for (const w of page.getWidgets()) {
        const obj = w.getObject()
        if (obj.isIndirect() && done.has(obj.asIndirect())) continue
        try {
          if (!(await refresh(doc, w))) all = false
        } catch {
          all = false
        }
      }
    } finally {
      free(page)
    }
  }
  if (!all) form.put('NeedAppearances', true)
}
