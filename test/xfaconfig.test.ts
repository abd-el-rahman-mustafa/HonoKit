import { describe, expect, it } from 'vitest'
import { PDFDocument } from 'pdf-lib'
import { xfaKind } from '@engine/forms'
import { free, mupdf, openPdf } from '@engine/mupdf'
import { applyOperation } from '@ops/index'

/**
 * A dynamic XFA form saved with its pages drawn: no /NeedsRendering, one field left (the signature
 * box in real files), and the form's configuration saying whether Acrobat must lay it out.
 */
async function savedWithPages(packets: Array<[string, string]> | string): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  const page = pdf.addPage([400, 400])
  pdf.getForm().createTextField('signature').addToPage(page, { x: 40, y: 320, width: 300, height: 24 })
  const doc = new mupdf.PDFDocument(new Uint8Array(await pdf.save()))
  try {
    const acro = doc.getTrailer().get('Root').get('AcroForm')
    if (typeof packets === 'string') {
      acro.put('XFA', doc.addStream(packets, {}))
    } else {
      const xfa = doc.newArray()
      for (const [name, body] of packets) {
        xfa.push(doc.newString(name))
        xfa.push(doc.addStream(body, {}))
      }
      acro.put('XFA', xfa)
    }
    return new Uint8Array(doc.saveToBuffer('compress').asUint8Array())
  } finally {
    doc.destroy()
  }
}

const config = (value: string): string =>
  `<config xmlns="http://www.xfa.org/schema/xci/3.1/"><acrobat><acrobat7><dynamicRender>${value}</dynamicRender></acrobat7></acrobat></config>`
const template = '<template xmlns="http://www.xfa.org/schema/xfa-template/3.3/"><subform name="form1"/></template>'

function kindOf(bytes: Uint8Array): ReturnType<typeof xfaKind> {
  const doc = openPdf(bytes)
  try {
    return xfaKind(doc)
  } finally {
    free(doc)
  }
}

describe('a dynamic XFA form saved with its pages drawn', () => {
  it('is dynamic when its configuration requires dynamic rendering', async () => {
    expect(kindOf(await savedWithPages([['config', config('required')], ['template', template]]))).toBe('dynamic')
    // A namespace prefix and spaces around the value change nothing.
    const prefixed = '<x:config xmlns:x="http://www.xfa.org/schema/xci/3.1/"><x:acrobat><x:acrobat7><x:dynamicRender> required </x:dynamicRender></x:acrobat7></x:acrobat></x:config>'
    expect(kindOf(await savedWithPages([['config', prefixed]]))).toBe('dynamic')
  })

  it('reads the configuration inside a single XDP stream too', async () => {
    const xdp = `<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/">${config('required')}${template}</xdp:xdp>`
    expect(kindOf(await savedWithPages(xdp))).toBe('dynamic')
  })

  it('stays hybrid when rendering is forbidden, missing, or only named outside the configuration', async () => {
    expect(kindOf(await savedWithPages([['config', config('forbidden')], ['template', template]]))).toBe('hybrid')
    expect(kindOf(await savedWithPages([['template', template]]))).toBe('hybrid')
    // The same element in the template, or at another place in the configuration, is not the setting.
    const inTemplate = '<template><acrobat><acrobat7><dynamicRender>required</dynamicRender></acrobat7></acrobat></template>'
    expect(kindOf(await savedWithPages([['config', config('forbidden')], ['template', inTemplate]]))).toBe('hybrid')
    const elsewhere = '<config><present><dynamicRender>required</dynamicRender></present></config>'
    expect(kindOf(await savedWithPages([['config', elsewhere]]))).toBe('hybrid')
    // A configuration with no end tag counts as not required.
    expect(kindOf(await savedWithPages([['config', '<config><acrobat><acrobat7><dynamicRender>required</dynamicRender>']]))).toBe('hybrid')
  })

  it('keeps its XFA: filling is refused instead of dropping the form Acrobat lays out', async () => {
    const src = await savedWithPages([['config', config('required')], ['template', template]])
    const failure = await applyOperation(src, { op: 'fillForm', values: [{ page: 0, index: 0, value: 'x' }] }).catch((e) => e)
    expect(failure).toMatchObject({ code: 'unsupported', key: 'xfa.dynamic' })
  })
})
