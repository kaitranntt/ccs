import type { EngineInterface, Register } from 'claude-code'

// CCS (the `ccs` launcher) exports this when it starts Claude Code on a Claude
// pool of two or more accounts, pointing at a JSON file it rewrites every 10 s
// with each account's live usage, read from CLIProxyAPI (see
// src/cliproxy/accounts/session-pool.ts): { version: 1, accounts: [...] }.
const POLL_MS = 5_000

// A reset time is shown only once a window is this full; below it the row
// stays short enough for a narrow terminal.
const SHOW_RESET_AT_PERCENT = 75

const STALE_MS = 15 * 60_000

type PoolWindow = { usedPercent: number; resetAt: string | null }

type PoolAccount = {
  name: string
  isDefault: boolean
  fiveHour: PoolWindow | null
  weekly: PoolWindow | null
  observedAt: string | null
  source: 'proxy' | 'probe' | 'none'
}

type PoolFile = {
  version: number
  updatedAt: string
  proxyOk: boolean
  accounts: PoolAccount[]
}

function isWindow(w: unknown): w is PoolWindow | null {
  return (
    w === null ||
    (typeof w === 'object' &&
      typeof (w as PoolWindow).usedPercent === 'number' &&
      (typeof (w as PoolWindow).resetAt === 'string' || (w as PoolWindow).resetAt === null))
  )
}

export function parsePool(text: string): PoolFile | null {
  try {
    const parsed = JSON.parse(text) as Partial<PoolFile>
    if (parsed.version !== 1 || !Array.isArray(parsed.accounts)) return null
    const accounts = parsed.accounts.filter(
      (a): a is PoolAccount =>
        typeof a === 'object' &&
        a !== null &&
        typeof a.name === 'string' &&
        isWindow(a.fiveHour) &&
        isWindow(a.weekly),
    )
    return { ...(parsed as PoolFile), proxyOk: parsed.proxyOk === true, accounts }
  } catch {
    return null
  }
}

/** Time left: "4d 7h", "3h", "50m", or "reset". */
export function formatLeft(ms: number): string {
  if (ms <= 0) return 'reset'
  const minutes = Math.floor(ms / 60_000)
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h`
  return `${minutes % 60}m`
}

function formatWindow(label: string, w: PoolWindow | null, mark: string, now: number): string | null {
  if (!w) return null
  const resetMs = w.resetAt ? Date.parse(w.resetAt) : NaN
  // A window whose reset has passed holds dead numbers.
  if (Number.isFinite(resetMs) && resetMs <= now) return null
  const left =
    w.usedPercent >= SHOW_RESET_AT_PERCENT && Number.isFinite(resetMs)
      ? ` (${formatLeft(resetMs - now)})`
      : ''
  return `${label} ${w.usedPercent}%${mark}${left}`
}

// One row, cut at the terminal's width, so it stays plain and short:
// "Pool: alice 5h 92% (2h) wk 58% | work 5h 8% wk 8% | team wk 19%~".
// "~" marks numbers that may be out of date: observed more than STALE_MS ago
// (no request through the proxy on that account lately, and no newer probe),
// or the proxy's latest read failed.
export function formatPool(pool: PoolFile, now: number): string | undefined {
  if (pool.accounts.length === 0) return undefined
  const parts = pool.accounts.map(account => {
    const observedMs = account.observedAt ? Date.parse(account.observedAt) : NaN
    const fresh = pool.proxyOk && Number.isFinite(observedMs) && now - observedMs <= STALE_MS
    const mark = fresh ? '' : '~'
    const windows = [
      formatWindow('5h', account.fiveHour, mark, now),
      formatWindow('wk', account.weekly, mark, now),
    ].filter((w): w is string => w !== null)
    return `${account.name} ${windows.length > 0 ? windows.join(' ') : 'n/a'}`
  })
  return `Pool: ${parts.join(' | ')}`
}

async function poll($: EngineInterface, file: string): Promise<void> {
  let text: string
  try {
    text = await $.fs.read(file)
  } catch {
    return // not written yet, or the session's ccs already removed it
  }
  const pool = parsePool(text)
  $.ui.status(pool ? formatPool(pool, await $.clock.now()) : undefined)
}

export const register: Register = (on, options) => {
  // userConfig `status_line` (default on); off hides the row.
  const showStatus = options.status_line !== false
  on('session.start', async ($, e, next) => {
    if (!showStatus) {
      // Turned off mid-session: take down the line the last load pinned.
      $.ui.status(undefined)
      return next(e)
    }
    const file = await $.env.get('CCS_SESSION_POOL_FILE')
    if (file) {
      void poll($, file)
      $.clock.every(POLL_MS, () => void poll($, file))
    }
    return next(e)
  })
}
