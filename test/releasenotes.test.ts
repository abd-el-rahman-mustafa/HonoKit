import { describe, expect, it } from 'vitest'
import { notesOf, readNotes } from '@shared/releaseNotes'

const text = (html: string): string[] => readNotes(html).map((b) => `${b.kind}: ${b.parts.map((p) => (p.bold ? `*${p.text}*` : p.text)).join('')}`)

/** "What's new" from the HTML GitHub's release feed carries (decisions §150). */
describe('release notes', () => {
  it('keeps what is new, and leaves the title and the download table out', () => {
    expect(
      text(`<h2>HonoKit 0.25.0 for Windows</h2>
<h2>What&#39;s new</h2>
<p><strong>Please update.</strong> Arabic digits (٠٥٠) &amp; more.</p>
<ul>
<li><strong>Batch:</strong> Protect
works.</li>
<li><p>PDF to <em>Excel</em></p></li>
</ul>
<h3>Also</h3><p>Small things</p>
<h2>Download</h2>
<table><tr><td>HonoKit-Setup.exe</td></tr></table><p>Not yet signed</p>`)
    ).toEqual(['text: *Please update.* Arabic digits (٠٥٠) & more.', 'item: *Batch:* Protect works.', 'item: PDF to Excel', 'heading: Also', 'text: Small things'])
  })

  it('reads notes without that heading, up to Download', () => {
    expect(text('<h2>HonoKit 0.9</h2><p>Fixes.</p><h2>Download</h2><p>Setup</p>')).toEqual(['text: Fixes.'])
  })

  it('takes nothing from a release that only says how to install (as those up to 0.24.1)', () => {
    const old = '<h2>HonoKit 0.24.1 for Windows</h2><table><tr><td>HonoKit-Setup.exe</td></tr></table><p>latest.yml is for updates.</p><p>Not yet signed</p>'
    expect(text(old)).toEqual([])
    expect(notesOf('0.26.0', [{ version: '0.26.0', note: '<p>B</p>' }, { version: '0.24.1', note: old }]).map((n) => n.version)).toEqual(['0.26.0'])
  })

  it('never passes markup or scripts on: only words', () => {
    expect(text('<p>&lt;img src=x onerror=alert(1)&gt; <img src=x onerror="alert(1)">ok</p><script>alert(1)</script>')).toEqual(['text: <img src=x onerror=alert(1)> ok'])
    expect(text('')).toEqual([])
    expect(text('<p')).toEqual([])
  })

  it('holds very long notes to a readable length', () => {
    expect(readNotes('<p>word</p>'.repeat(500)).length).toBeLessThanOrEqual(40)
    expect(readNotes(`<p>${'x'.repeat(9000)}</p>`)[0]!.parts[0]!.text.length).toBe(1500)
  })

  it('lists every version since the one installed, and skips those that say nothing', () => {
    expect(
      notesOf('0.26.0', [
        { version: '0.26.0', note: '<p>B</p>' },
        { version: '0.25.1', note: null },
        { version: '0.25.0', note: '<p>A</p>' }
      ]).map((n) => n.version)
    ).toEqual(['0.26.0', '0.25.0'])
    expect(notesOf('0.26.0', '<p>B</p>')).toEqual([{ version: '0.26.0', blocks: [{ kind: 'text', parts: [{ text: 'B' }] }] }])
    expect(notesOf('0.26.0', null)).toEqual([])
  })
})
