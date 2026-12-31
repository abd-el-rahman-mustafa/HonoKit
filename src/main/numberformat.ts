/**
 * A cell's number or date as Excel shows it, from the cell's number format, for the workbooks our own
 * route turns into PDF (docs/decisions.md §160): 0.15 with "0%" is "15%", 46027 with "dd/mm/yyyy" is
 * "05/01/2026". Fractions and conditional sections, which few sheets use, are shown as plain numbers.
 */

const DAY = 86_400_000

/** A date as Excel counts it: days since 1900 (exceljs has already taken off a 1904 workbook's difference). */
export const serialOf = (date: Date): number => date.getTime() / DAY + 25569

/** The formats that follow the PC's own settings, and one exceljs writes with a quoted "h". Day first, as in the Gulf and Europe. */
const SYSTEM: Record<string, string> = {
  'mm-dd-yy': 'dd/mm/yyyy',
  'm/d/yy "h":mm': 'dd/mm/yyyy h:mm',
  'm/d/yy h:mm': 'dd/mm/yyyy h:mm'
}

const TOKEN = /\[(?:h+|m+|s+)\]|"[^"]*"|\\.|_.|\*.|\[[^\]]*\]|AM\/PM|A\/P|General|y+|m+|d+|h+|s+(?:\.0+)?|E[+-]0+|./gi

/** The format's sections, for positive numbers, negative ones and zero (a ";" in quotes parts nothing). */
function sectionsOf(format: string): string[] {
  const out = ['']
  for (const t of format.match(/"[^"]*"|\\.|\[[^\]]*\]|./g) ?? []) {
    if (t === ';') out.push('')
    else out[out.length - 1] += t
  }
  return out
}

/** What a token that is only text shows; null when it means something. */
function literal(token: string): string | null {
  if (token.startsWith('"')) return token.slice(1, -1)
  if (token.length === 2 && token[0] === '\\') return token[1]!
  if (token.length === 2 && token[0] === '_') return ' '
  if (token.length === 2 && token[0] === '*') return ''
  // A currency "[$AED-409]" shows its sign; a colour or a language shows nothing.
  if (/^\[(?!h+\]|m+\]|s+\])/i.test(token)) return /^\[\$([^\]-]*)/.exec(token)?.[1] ?? ''
  return null
}

const isHalfDay = (token: string): boolean => /^(?:AM\/PM|A\/P)$/i.test(token)

const isDate = (section: string): boolean => (section.match(TOKEN) ?? []).some((t) => literal(t) === null && /^(?:\[[hms]+\]|[ymdhs]+(?:\.0+)?)$/i.test(t))

/** As a cell without a format shows it: a whole number in full, others to eleven digits, so 0.1 + 0.2 is 0.3. */
const general = (n: number): string =>
  Number.isSafeInteger(n) ? String(n) : String(Number(n.toPrecision(11))).replace(/e([+-])(\d+)$/, (_, sign: string, e: string) => `E${sign}${e.padStart(2, '0')}`)

function dateText(serial: number, section: string): string {
  if (/\[\$-F800\]/i.test(section)) section = 'dddd, d mmmm yyyy'
  else if (/\[\$-F400\]/i.test(section)) section = 'h:mm:ss AM/PM'
  // The language of month and day names: "[$-ar-AE]", or a code whose last ten bits are Arabic's.
  const tag = /\[\$[^\]-]*-([^\]]+)\]/.exec(section)?.[1] ?? ''
  const arabic = /^ar\b/i.test(tag) || (/^[0-9a-f]+$/i.test(tag) && (parseInt(tag, 16) & 0x3ff) === 1)
  const part = (options: Intl.DateTimeFormatOptions): string => new Intl.DateTimeFormat(arabic ? 'ar-AE' : 'en-US', { ...options, timeZone: 'UTC' }).format(date)
  const tokens = section.match(TOKEN) ?? []
  // Whole seconds, unless the format shows parts of one: 10:30 is stored a hair before it.
  const fine = tokens.some((t) => /^s+\.0+$/i.test(t)) ? 1 : 1000
  const date = new Date(Math.round(((serial - 25569) * DAY) / fine) * fine)
  const total = Math.round((serial * DAY) / 1000)
  const half = tokens.some(isHalfDay)
  const pad = (n: number, t: string): string => String(n).padStart(Math.min(2, t.length), '0')
  let clock = ''
  return tokens
    .map((t, i) => {
      const text = literal(t)
      if (text !== null) return text
      const kind = t[0] === '[' ? t[1]!.toLowerCase() : t[0]!.toLowerCase()
      if (t[0] === '[') {
        clock = kind
        return String(Math.floor(total / (kind === 'h' ? 3600 : kind === 'm' ? 60 : 1))).padStart(t.length - 2, '0')
      }
      if (isHalfDay(t)) return t.length === 3 ? (date.getUTCHours() < 12 ? 'A' : 'P') : date.getUTCHours() < 12 ? 'AM' : 'PM'
      if (kind === 'y') return t.length <= 2 ? String(date.getUTCFullYear() % 100).padStart(2, '0') : String(date.getUTCFullYear())
      if (kind === 'd') return t.length <= 2 ? pad(date.getUTCDate(), t) : part({ weekday: t.length === 3 ? 'short' : 'long' })
      if (kind === 'h') {
        clock = 'h'
        return pad(half ? date.getUTCHours() % 12 || 12 : date.getUTCHours(), t)
      }
      if (kind === 's') {
        clock = 's'
        const [whole, parts = ''] = t.split('.')
        return pad(date.getUTCSeconds(), whole!) + (parts ? `.${String(date.getUTCMilliseconds()).padStart(3, '0').slice(0, parts.length)}` : '')
      }
      if (kind === 'm') {
        // Minutes after hours or before seconds; months everywhere else.
        const next = tokens.slice(i + 1).find((x) => literal(x) === null && /^\[?[ymdhs]/i.test(x))
        const minutes = clock === 'h' || (!!next && /^\[?s/i.test(next))
        if (minutes) {
          clock = 'm'
          return pad(date.getUTCMinutes(), t)
        }
        return t.length <= 2 ? pad(date.getUTCMonth() + 1, t) : t.length === 5 ? part({ month: 'long' })[0]! : part({ month: t.length === 3 ? 'short' : 'long' })
      }
      return t
    })
    .join('')
}

/** Rounded as people round it: 1.005 to two places is 1.01, though the number stored is a little less. */
function rounded(n: number, places: number): string {
  const s = String(Number(n.toPrecision(15)))
  if (/e/.test(s) || places > 15) return n.toFixed(Math.min(20, places))
  return Number(`${Math.round(Number(`${s}e${places}`))}e-${places}`).toFixed(places)
}

/** A number that is not negative, in one section of a format; null when the section is of a kind not drawn here. */
function numberText(n: number, section: string): string | null {
  type Part = { text: string } | { digit: string }
  const parts: Part[] = []
  let point = -1
  let commas = 0
  let grouped = false
  let exponent = ''
  for (const t of section.match(TOKEN) ?? []) {
    const text = literal(t)
    if (text !== null) parts.push({ text })
    else if (/^General$/i.test(t)) parts.push({ text: general(n) })
    else if (/^[0#?]$/.test(t)) {
      if (commas) grouped = true
      commas = 0
      parts.push({ digit: t })
    } else if (t === '.' && point < 0) {
      point = parts.length
      parts.push({ text: '.' })
    } else if (t === ',') {
      if (parts.some((p) => 'digit' in p)) commas++
    } else if (t === '%') {
      n *= 100
      parts.push({ text: '%' })
    } else if (/^E[+-]0+$/i.test(t)) {
      exponent = t
      parts.push({ text: '\0' })
    } else if (t === '/' && parts.some((p) => 'digit' in p)) return null
    else if (t === '@') return null
    else parts.push({ text: t })
  }
  const slots = parts.flatMap((p, i) => ('digit' in p ? [i] : []))
  if (!slots.length) return parts.map((p) => ('text' in p ? p.text : '')).join('')
  // Commas after the last digit divide by a thousand each ("#,##0,").
  n /= 1000 ** commas
  const before = slots.filter((i) => point < 0 || i < point)
  const after = slots.filter((i) => point >= 0 && i > point)
  let power = 0
  if (exponent && n > 0) {
    power = Math.floor(Math.log10(n))
    n /= 10 ** power
    if (Number(rounded(n, after.length)) >= 10) {
      n /= 10
      power++
    }
  }
  if (n >= 1e21) return null
  const [whole = '', fraction = ''] = rounded(n, after.length).split('.')
  const shown = parts.map((p) => ('text' in p ? p.text : ''))
  // The whole number fills its places from the last one; what is left over goes before the first.
  const digits = whole === '0' ? [] : [...whole]
  let placed = 0
  const put = (i: number, c: string): void => {
    shown[i] = c + (grouped && placed > 0 && placed % 3 === 0 && c.trim() ? ',' : '') + shown[i]
    placed++
  }
  for (const i of [...before].reverse()) {
    const kind = (parts[i] as { digit: string }).digit
    const c = digits.pop()
    if (c !== undefined) put(i, c)
    else if (kind === '0') put(i, '0')
    else if (kind === '?') put(i, ' ')
  }
  const first = before[0] ?? (point >= 0 ? point : slots[0]!)
  while (digits.length) put(first, digits.pop()!)
  // Places that may stay empty do, from the end: "0.##" shows 1.5, not 1.50.
  let last = fraction.length
  while (last > 0 && fraction[last - 1] === '0' && (parts[after[last - 1]!] as { digit: string }).digit !== '0') last--
  after.forEach((i, k) => {
    shown[i] = k < last ? fraction[k]! : ''
  })
  const sign = power < 0 ? '-' : exponent[1] === '+' ? '+' : ''
  return shown.join('').replace('\0', `E${sign}${String(Math.abs(power)).padStart(exponent.length - 2, '0')}`)
}

/** The text a cell shows for `value` (a date as its serial number) with its number format. */
export function formatNumber(value: number, format: string | undefined): string {
  if (!format || /^general$/i.test(format) || format === '@' || /\[[<>=]/.test(format)) return general(value)
  const sections = sectionsOf(SYSTEM[format] ?? format)
  const first = sections[0]!
  if (isDate(first)) return value < 0 ? general(value) : dateText(value, first)
  const section = value < 0 && sections.length > 1 ? sections[1]! : value === 0 && sections.length > 2 ? sections[2]! : first
  const text = numberText(Math.abs(value), section)
  if (text === null) return general(value)
  // A section of its own for negatives carries its own sign or brackets; "-0.00" is just zero.
  return value < 0 && sections.length === 1 && /[1-9]/.test(text) ? `-${text}` : text.trim()
}
