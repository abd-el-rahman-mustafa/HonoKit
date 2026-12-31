import { utilityProcess, type UtilityProcess } from 'electron'
import { join } from 'node:path'
import { BRAND } from '@shared/brand'
import type { ApiError, EngineRestart, Progress, Result } from '@shared/ipc'

/**
 * The main process's handle on the worker. Calls are queued in order and answered
 * by id. If a file breaks the engine, the worker hands over its open documents and a
 * new one goes on with them. If the worker dies outright it is started again, but the
 * documents it held are gone. Either way the calls in flight fail with a clear error,
 * and the interface is told.
 */
export class WorkerClient {
  private child: UtilityProcess | null = null
  private ready: Promise<void> | null = null
  private next = 1
  private readonly pending = new Map<number, { resolve: (r: Result<unknown>) => void }>()

  constructor(
    private readonly resources: string,
    /** What the worker is told as it starts: where unsaved work is kept, and whether it is. */
    private readonly environment: () => Record<string, string>,
    private readonly onProgress: (p: Progress | null) => void,
    /** The documents that are open again, or null when the worker took them with it. */
    private readonly onRestart: (now: EngineRestart | null) => void
  ) {}

  private start(): Promise<void> {
    if (this.ready) return this.ready
    this.ready = new Promise((resolve) => {
      const child = utilityProcess.fork(join(import.meta.dirname, 'worker.js'), [], {
        serviceName: `${BRAND.name} worker`,
        env: { ...process.env, POWERPDF_RESOURCES: this.resources, ...this.environment() },
        stdio: 'inherit',
        // MuPDF's object handles are freed by finalizers; the worker collects garbage after each request (decisions §59).
        execArgv: ['--expose-gc']
      })
      this.child = child
      child.on('message', (message: { id?: number; ok?: boolean; value?: unknown; error?: ApiError; progress?: Progress | null; ready?: boolean; rescue?: unknown }) => {
        if (this.child !== child) return
        if (message.ready) return resolve()
        if ('progress' in message) return this.onProgress(message.progress ?? null)
        if (message.id === undefined) return
        const waiting = this.pending.get(message.id)
        this.pending.delete(message.id)
        // The answer itself stands; the engine that gave it is replaced before anything else is asked.
        if (message.rescue) this.takeOver(message.rescue)
        waiting?.resolve(message.ok ? { ok: true, value: message.value } : { ok: false, error: message.error! })
      })
      child.on('exit', (code) => {
        if (this.child !== child) return
        this.drop(`The document engine stopped unexpectedly (${code}).`)
        if (code !== 0) this.onRestart(null)
      })
    })
    return this.ready
  }

  /** Lets go of the worker: what was asked of it fails, and the next call starts a new one. */
  private drop(message: string): void {
    this.child = null
    this.ready = null
    const lost = [...this.pending.values()]
    this.pending.clear()
    for (const p of lost) p.resolve({ ok: false, error: { code: 'internal', message, key: 'error.engineRestarted' } })
    this.onProgress(null)
  }

  /** The worker's engine is broken: a new worker opens its documents again before anything else is asked of it. */
  private takeOver(rescue: unknown): void {
    const old = this.child
    this.drop('The document engine was restarted.')
    old?.kill()
    void this.call<EngineRestart>('restore', rescue).then((r) => r.ok && this.onRestart(r.value))
  }

  async call<T>(method: string, ...args: unknown[]): Promise<Result<T>> {
    await this.start()
    const id = this.next++
    return new Promise<Result<T>>((resolve) => {
      this.pending.set(id, { resolve: resolve as (r: Result<unknown>) => void })
      this.child!.postMessage({ id, method, args })
    })
  }

  /** Ends the worker and what it has open; the next call starts a new one. */
  restart(): void {
    const old = this.child
    this.drop('The document engine was restarted.')
    old?.kill()
  }

  stop(): void {
    this.child?.kill()
  }
}
