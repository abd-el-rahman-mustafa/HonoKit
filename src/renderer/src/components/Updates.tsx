import clsx from 'clsx'
import { ArrowDownToLine, CheckCircle2, CircleAlert, RefreshCw, RotateCw, Sparkles } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { BRAND } from '@shared/brand'
import type { UpdateState } from '@shared/ipc'
import type { NoteBlock, VersionNotes } from '@shared/releaseNotes'
import { formatBytes } from '../i18n'
import { setDialog, useStore, useT, type Dialog } from '../store'
import { Logo } from './Home'
import { Modal } from './Overlays'
import { Button, Spinner } from './ui'

/**
 * Updates as the person meets them (decisions §150): a bar under the title bar, a page in Settings
 * and "What's new". All three show the same state from the main process, so a download started in one
 * is seen, and can be stopped, in the others. Nothing downloads without a click.
 */

const get = (): void => void window.api.downloadUpdate()
const openPage = (): void => void window.api.openExternal(BRAND.releasesUrl)

/** The button that gets a found version: a download, or the download page for a copy that cannot update itself. */
function GetButton({ canInstall, className }: { canInstall: boolean; className?: string }) {
  const t = useT()
  return (
    <Button variant="primary" className={className} onClick={canInstall ? get : openPage} data-update-get="">
      {t(canInstall ? 'update.get' : 'openReleases')}
    </Button>
  )
}

function RestartButton({ className }: { className?: string }) {
  const t = useT()
  return (
    <Button variant="primary" className={className} onClick={() => void window.api.installUpdate()} data-update-restart="">
      {t('update.restart')}
    </Button>
  )
}

function ProgressBar({ percent, label, className }: { percent: number; label: string; className?: string }) {
  return (
    <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className={clsx('overflow-hidden bg-line', className)}>
      <div className="h-full bg-accent transition-[width] duration-300 motion-reduce:transition-none" style={{ width: `${percent}%` }} />
    </div>
  )
}

/** "45 MB of 174 MB", or only the percentage while the size is not known. */
function useAmount(): (u: Extract<UpdateState, { state: 'downloading' }>) => string {
  const t = useT()
  const language = useStore((s) => s.settings?.language ?? 'en')
  return (u) =>
    u.total > 0
      ? t('update.amount', { done: formatBytes(language, u.transferred), total: formatBytes(language, u.total) })
      : new Intl.NumberFormat(language === 'ar' ? 'ar-EG' : 'en-US', { style: 'percent' }).format(u.percent / 100)
}

/** The size of a download, as " · 174 MB" after a sentence. */
function useSize(): (bytes: number | undefined) => string {
  const language = useStore((s) => s.settings?.language ?? 'en')
  return (bytes) => (bytes ? ` · ${formatBytes(language, bytes)}` : '')
}

function useProblem(): (u: Extract<UpdateState, { state: 'error' }>) => string {
  const t = useT()
  return (u) => (u.offline ? t('update.offline') : t(u.during === 'download' ? 'update.downloadFailed' : 'update.checkFailed'))
}

// --- the bar under the title bar -------------------------------------------------------------------

/**
 * One line when there is news: a version found, its download, a restart waiting, a download that
 * stopped, or the first start after an update. "Later" hides it until the next start or the next step.
 */
export function UpdateBanner() {
  const t = useT()
  const update = useStore((s) => s.update)
  const updated = useStore((s) => s.settings?.updated)
  const [hidden, setHidden] = useState<string | null>(null)
  const amount = useAmount()
  const problem = useProblem()
  if (!BRAND.online) return null

  const row = (key: string, look: { icon: ReactNode; title: string; detail?: string; bad?: boolean; bar?: ReactNode }, actions: ReactNode, later: string | null = t('update.later'), onLater = (): void => setHidden(key)) =>
    hidden === key ? null : (
      <div className={clsx('@container relative flex h-12 shrink-0 items-center gap-2 border-b border-line px-4 text-[13px]', look.bad ? 'bg-[color-mix(in_srgb,var(--danger)_10%,var(--surface))]' : 'bg-accent-soft')} role="status" data-update-banner={key.split(' ')[0]}>
        <span className={clsx('shrink-0', look.bad ? 'text-danger' : 'text-accent')}>{look.icon}</span>
        <span className="min-w-0 flex-1 truncate">
          <span className="font-medium">{look.title}</span>
          {look.detail && <bdi className="ms-2 text-muted @max-[720px]:hidden">{look.detail}</bdi>}
        </span>
        {actions}
        {later && (
          <Button variant="ghost" className="h-7! px-3!" onClick={onLater} data-update-later="">
            {later}
          </Button>
        )}
        {look.bar}
      </div>
    )
  const news = (version: string, notes: VersionNotes[], now = false): ReactNode =>
    notes.length > 0 && (
      <Button variant="ghost" className="h-7! px-3!" onClick={() => setDialog({ kind: 'whatsNew', version, notes, now })} data-update-news="">
        {t('update.whatsNew')}
      </Button>
    )

  switch (update.state) {
    case 'available':
      return row(
        `available ${update.version}`,
        { icon: <Sparkles size={17} />, title: t('update.available', { app: BRAND.name, version: update.version }), detail: t('update.availableHint') },
        <>
          {news(update.version, update.notes)}
          <GetButton canInstall={update.canInstall} className="h-7!" />
        </>
      )
    case 'downloading':
      return row(
        `downloading ${update.version}`,
        {
          icon: <ArrowDownToLine size={17} />,
          title: t('update.downloading', { version: update.version }),
          detail: amount(update),
          bar: <ProgressBar percent={update.percent} label={t('update.downloading', { version: update.version })} className="absolute inset-x-0 bottom-0 h-[3px]" />
        },
        <Button variant="ghost" className="h-7! px-3!" onClick={() => void window.api.cancelUpdate()} data-update-cancel="">
          {t('cancel')}
        </Button>,
        t('update.hide')
      )
    case 'ready':
      return row(
        `ready ${update.version}`,
        { icon: <RotateCw size={17} />, title: t('update.ready', { app: BRAND.name, version: update.version }), detail: t('update.readyHint') },
        <RestartButton className="h-7!" />
      )
    case 'error':
      // A check that failed is told in Settings, where it was asked for; a download was asked for here.
      if (update.during === 'check') break
      return row(
        `failed ${update.version ?? ''}`,
        { icon: <CircleAlert size={17} />, title: t('update.stopped', { version: update.version ?? '' }), detail: problem(update), bad: true },
        <Button variant="primary" className="h-7!" onClick={get}>
          {t('update.retry')}
        </Button>
      )
  }
  if (updated && updated.version === window.api.version)
    return row(
      `updated ${updated.version}`,
      { icon: <CheckCircle2 size={17} />, title: t('update.updated', { app: BRAND.name, version: updated.version }) },
      news(updated.version, updated.notes, true),
      t('close'),
      async () => useStore.setState({ settings: await window.api.updateSeen() })
    )
  return null
}

// --- what's new ------------------------------------------------------------------------------------

/** Release notes, drawn from plain blocks. They are written in English, so they read left to right. */
function Notes({ notes }: { notes: VersionNotes[] }) {
  const t = useT()
  const parts = (b: NoteBlock): ReactNode => b.parts.map((p, i) => (p.bold ? <strong key={i} className="font-semibold">{p.text}</strong> : <span key={i}>{p.text}</span>))
  return (
    <div className="flex flex-col gap-5" data-update-notes="">
      {notes.map((n) => (
        <section key={n.version} className="flex flex-col gap-2">
          {notes.length > 1 && <h4 className="text-[12px] font-semibold text-muted">{t('version', { version: n.version })}</h4>}
          <div className="flex flex-col gap-2 text-start text-[13px] leading-relaxed" dir="ltr" lang="en">
            {n.blocks.map((b, i) =>
              b.kind === 'heading' ? (
                <h5 key={i} className="pt-1 font-semibold" dir="auto">
                  {parts(b)}
                </h5>
              ) : b.kind === 'item' ? (
                <div key={i} className="flex gap-2.5">
                  <span className="mt-[9px] h-1 w-1 shrink-0 rounded-full bg-muted" aria-hidden="true" />
                  <p dir="auto">{parts(b)}</p>
                </div>
              ) : (
                <p key={i} dir="auto">
                  {parts(b)}
                </p>
              )
            )}
          </div>
        </section>
      ))}
    </div>
  )
}

export function WhatsNewDialog({ dialog }: { dialog: Extract<Dialog, { kind: 'whatsNew' }> }) {
  const t = useT()
  const update = useStore((s) => s.update)
  const close = (): void => setDialog(null)
  const offered = !dialog.now && update.state === 'available'
  return (
    <Modal title={t('update.whatsNewIn', { app: BRAND.name, version: dialog.version })} onClose={close} width={560}>
      <Notes notes={dialog.notes} />
      <div className="sticky -bottom-4 -mx-5 -mb-4 flex justify-end gap-2 border-t border-line bg-surface px-5 py-3">
        <Button onClick={close} autoFocus>
          {t('close')}
        </Button>
        {offered && (
          <span className="contents" onClick={close}>
            <GetButton canInstall={update.canInstall} />
          </span>
        )}
      </div>
    </Modal>
  )
}

// --- Settings › Updates ------------------------------------------------------------------------------

/** Which version this is, where the update stands, and the one thing to do next. */
export function UpdatePanel() {
  const t = useT()
  const update = useStore((s) => s.update)
  const language = useStore((s) => s.settings?.language ?? 'en')
  const amount = useAmount()
  const size = useSize()
  const problem = useProblem()
  const time = (ms: number): string => new Intl.DateTimeFormat(language === 'ar' ? 'ar-AE' : 'en-GB', { timeStyle: 'short' }).format(ms)
  const checkNow = (
    <Button icon={<RefreshCw size={14} />} onClick={() => void window.api.checkForUpdates()} data-update-check="">
      {t('checkNow')}
    </Button>
  )
  const view = ((): { title: string; detail?: string; mark: ReactNode; action: ReactNode } => {
    const installed = t('update.installed', { version: window.api.version })
    switch (update.state) {
      case 'checking':
        return { title: t('update.checking'), detail: installed, mark: <Spinner size={18} />, action: null }
      case 'none':
        return { title: t('update.none'), detail: `${installed} · ${t('update.checkedAt', { time: time(update.checkedAt) })}`, mark: <CheckCircle2 size={20} className="text-ok" />, action: checkNow }
      case 'available':
        return { title: t('update.available', { app: BRAND.name, version: update.version }), detail: installed + size(update.size), mark: <Sparkles size={20} className="text-accent" />, action: <GetButton canInstall={update.canInstall} /> }
      case 'downloading':
        return {
          title: t('update.downloading', { version: update.version }),
          detail: amount(update),
          mark: <ArrowDownToLine size={20} className="text-accent" />,
          action: (
            <Button onClick={() => void window.api.cancelUpdate()} data-update-cancel="">
              {t('cancel')}
            </Button>
          )
        }
      case 'ready':
        return { title: t('update.ready', { app: BRAND.name, version: update.version }), detail: t('update.readyHint'), mark: <RotateCw size={20} className="text-accent" />, action: <RestartButton /> }
      case 'error':
        return {
          title: update.during === 'download' ? t('update.stopped', { version: update.version ?? '' }) : t('update.notChecked'),
          detail: problem(update),
          mark: <CircleAlert size={20} className="text-danger" />,
          action: (
            <Button icon={<RefreshCw size={14} />} onClick={update.during === 'download' ? get : () => void window.api.checkForUpdates()}>
              {t('update.retry')}
            </Button>
          )
        }
      default:
        return { title: installed, ...(update.state === 'disabled' ? { detail: t('update.disabled') } : {}), mark: null, action: checkNow }
    }
  })()
  const notes = 'notes' in update ? update.notes : []
  return (
    <>
      <div className="flex shrink-0 flex-col overflow-hidden rounded-xl border border-line bg-surface" data-update-panel={update.state}>
        <div className="flex items-center gap-4 p-4">
          <Logo size={40} />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5" role="status">
            <span className="flex items-center gap-2 text-[14px] font-semibold">
              {view.title}
              {view.mark && <span className="flex shrink-0">{view.mark}</span>}
            </span>
            {view.detail && <span className="text-[12px] leading-snug text-muted">{view.detail}</span>}
          </div>
          <div className="shrink-0">{view.action}</div>
        </div>
        {update.state === 'downloading' && <ProgressBar percent={update.percent} label={view.title} className="h-1" />}
        {update.state === 'error' && !update.offline && update.message && (
          <details className="border-t border-line px-4 py-2.5 text-[12px] text-muted">
            <summary className="cursor-pointer">{t('update.details')}</summary>
            <p className="pt-1.5 break-words" dir="ltr">
              {update.message}
            </p>
          </details>
        )}
      </div>
      {notes.length > 0 && (
        <div className="flex shrink-0 flex-col gap-3 rounded-xl border border-line bg-surface p-4">
          <p className="text-[12px] font-semibold tracking-wider text-muted uppercase">{t('update.whatsNew')}</p>
          <Notes notes={notes} />
        </div>
      )}
    </>
  )
}
