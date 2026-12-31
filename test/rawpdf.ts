import { free, openPdf, saveBytes, SAVE_FINAL } from '@engine/mupdf'

/** Small hand-written PDFs, for what no writer library produces: odd forms, damaged trees, stray references. */

/** An object's body, or a stream's dictionary entries and its data. */
export type RawObject = string | [string, string]

/** Objects 1, 2, 3… as a PDF; object 1 is the catalogue. `lead` goes before the header. */
export function rawPdf(objects: RawObject[], lead = ''): Uint8Array {
  let text = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n'
  const at: number[] = []
  objects.forEach((o, i) => {
    at.push(text.length)
    text += `${i + 1} 0 obj\n${typeof o === 'string' ? o : `<<${o[0]}/Length ${o[1].length}>>\nstream\n${o[1]}\nendstream`}\nendobj\n`
  })
  const start = text.length
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}`
  text += `trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${start}\n%%EOF\n`
  return new Uint8Array(Buffer.from(lead + text, 'latin1'))
}

/** Every object in the file and every stream's data, as text: what anyone could read back from it. */
export function everything(bytes: Uint8Array): string {
  const doc = openPdf(bytes)
  try {
    let out = ''
    for (let i = 1; i < doc.countObjects(); i++) {
      const o = doc.newIndirect(i)
      if (o.resolve().isNull()) continue
      out += `\n${o.resolve().toString()}`
      if (!o.isStream()) continue
      const data = o.readStream()
      out += Buffer.from(data.asUint8Array()).toString('latin1')
      free(data)
    }
    return out
  } finally {
    free(doc)
  }
}

/** The bytes as Save writes them. */
export function asSaved(bytes: Uint8Array): Uint8Array {
  const doc = openPdf(bytes)
  try {
    return saveBytes(doc, SAVE_FINAL)
  } finally {
    free(doc)
  }
}
