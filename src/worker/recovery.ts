import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { RecoverableDoc } from '@shared/ipc'
import { writeStaged } from './staging'

/**
 * Unsaved work, kept on disk in case the app or the PC stops (docs/decisions.md §163). A few seconds after
 * a change, the document as it now is goes into the app's own data folder; saving it, undoing back to
 * the saved state or closing it takes the copy away again. What is found there at the next start was
 * never saved nor given up, and is offered. Passwords are never written: a protected document's copy is
 * as protected as the document.
 */

/** An open document as the recovery folder needs it. */
export interface OpenDoc {
  id: string
  name: string
  path: string | null
  bytes: Uint8Array
  stamp: number
  dirty: boolean
}

/** Changes that follow each other closely are written once. */
const QUIET = 3000
/** While someone keeps changing the document, a copy is still made this often. */
const LONGEST = 30_000
const ID = /^[0-9a-f-]{36}$/

export class Recovery {
  /** The state of each document that is on disk. */
  private readonly kept = new Map<string, number>()
  private readonly waiting = new Map<string, { timer: ReturnType<typeof setTimeout>; since: number; stamp: number }>()
  private latest = new Map<string, OpenDoc>()
  /** One file operation at a time, so a copy is never written after it was taken away. */
  private work: Promise<void> = Promise.resolve()

  constructor(
    private readonly folder: string | null,
    /** Off in incognito: nothing about the documents used stays on the disk. */
    private on = true,
    private readonly quiet = QUIET
  ) {}

  setOn(on: boolean): void {
    this.on = on
    this.sync([...this.latest.values()])
  }

  /** Told after every request what is open; plans the writing and removing. */
  sync(open: OpenDoc[]): void {
    if (!this.folder) return
    this.latest = new Map(open.map((d) => [d.id, d]))
    for (const d of open) {
      if (!this.on || !d.dirty) this.drop(d.id)
      else if (this.kept.get(d.id) !== d.stamp && this.waiting.get(d.id)?.stamp !== d.stamp) this.plan(d)
    }
    for (const id of new Set([...this.kept.keys(), ...this.waiting.keys()])) if (!this.latest.has(id)) this.drop(id)
  }

  private plan(d: OpenDoc): void {
    const before = this.waiting.get(d.id)
    if (before) clearTimeout(before.timer)
    const since = before?.since ?? Date.now()
    const wait = Math.max(0, Math.min(this.quiet, since + LONGEST - Date.now()))
    this.waiting.set(d.id, { since, stamp: d.stamp, timer: setTimeout(() => this.write(d.id), wait) })
  }

  private write(id: string): void {
    this.waiting.delete(id)
    this.queue(async () => {
      const d = this.latest.get(id)
      if (!d?.dirty || !this.on || this.kept.get(id) === d.stamp) return
      await mkdir(this.folder!, { recursive: true })
      // Marked as there first: closing the document while this is being written still removes it.
      this.kept.set(id, d.stamp)
      try {
        await writeStaged(this.file(id, 'pdf'), d.bytes)
        await writeStaged(this.file(id, 'json'), JSON.stringify({ name: d.name, path: d.path, at: Date.now() }))
      } catch (error) {
        // A full disk must not stop the work itself; the next change tries again.
        this.kept.set(id, -1)
        console.error('recovery: not written', error)
      }
    })
  }

  private drop(id: string): void {
    const waiting = this.waiting.get(id)
    if (waiting) clearTimeout(waiting.timer)
    this.waiting.delete(id)
    if (this.kept.delete(id)) this.queue(() => this.remove(id))
  }

  private queue(job: () => Promise<void>): void {
    this.work = this.work.then(job).catch((error) => console.error('recovery', error))
  }

  private file(id: string, ext: 'pdf' | 'json'): string {
    return join(this.folder!, `${id}.${ext}`)
  }

  private async remove(id: string): Promise<void> {
    await rm(this.file(id, 'json'), { force: true })
    await rm(this.file(id, 'pdf'), { force: true })
  }

  /** Writes at once what still waits, and answers when everything is on the disk. */
  async flush(): Promise<void> {
    for (const [id, w] of [...this.waiting]) {
      clearTimeout(w.timer)
      this.write(id)
    }
    await this.work
  }

  /** What an earlier run left: every copy that belongs to no open document, newest first. */
  async list(): Promise<RecoverableDoc[]> {
    if (!this.folder) return []
    await this.work
    const names = await readdir(this.folder).catch(() => [] as string[])
    const out: RecoverableDoc[] = []
    for (const name of names) {
      const id = name.endsWith('.json') ? name.slice(0, -5) : ''
      if (!ID.test(id) || this.latest.has(id)) continue
      try {
        const about = JSON.parse(await readFile(this.file(id, 'json'), 'utf8')) as { name?: unknown; path?: unknown; at?: unknown }
        if (!(await stat(this.file(id, 'pdf'))).size) continue
        out.push({ id, name: typeof about.name === 'string' ? about.name : 'PDF', path: typeof about.path === 'string' ? about.path : null, at: typeof about.at === 'number' ? about.at : 0 })
      } catch {
        // Half a pair: written when the PC stopped. Nothing to offer.
      }
    }
    return out.sort((a, b) => b.at - a.at)
  }

  async read(id: string): Promise<{ about: RecoverableDoc; bytes: Uint8Array } | null> {
    const about = (await this.list()).find((d) => d.id === id)
    return about ? { about, bytes: new Uint8Array(await readFile(this.file(id, 'pdf'))) } : null
  }

  /** Now open again under the same id: its copy stays until it is saved or closed. */
  adopt(id: string, stamp: number): void {
    this.kept.set(id, stamp)
  }

  async discard(ids: string[]): Promise<void> {
    if (!this.folder) return
    for (const id of ids) if (ID.test(id) && !this.latest.has(id)) this.queue(() => this.remove(id))
    await this.work
  }
}
