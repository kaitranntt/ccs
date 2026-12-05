import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { PoolAccount, PoolFile, PoolWindow } from '../types'

// CCS (the `ccs` launcher) exports CCS_SESSION_POOL_FILE when it starts Claude
// Code on a Claude pool of two or more accounts, pointing at a JSON file it
// rewrites every 10 s with each account's live usage, read from CLIProxyAPI
// (see src/cliproxy/accounts/session-pool.ts). This mod draws it as a row above
// the prompt, with bars, fitted to the band's width.
const POLL_MS = 5_000

// "~" marks numbers that may be out of date: observed more than STALE_MS ago
// (no request through the proxy on that account lately, and no newer probe),
// or the proxy's latest read failed.
const STALE_MS = 15 * 60_000

const pool = atom({ plugin: 'ccs-pool', key: 'pool' } as const, null)

// ---------------------------------------------------------------------------
// Parsing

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
    return {
      version: 1,
      updatedAt: String(parsed.updatedAt ?? ''),
      proxyOk: parsed.proxyOk === true,
      accounts,
    }
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Layout: lines of styled segments, independent of the drawing surface

export type Tone = 'dim' | 'plain' | 'ok' | 'warn' | 'critical'
export type Segment = { text: string; tone: Tone }
export type Line = Segment[]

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

function tone(percent: number): Tone {
  return percent >= 90 ? 'critical' : percent >= 75 ? 'warn' : 'ok'
}

// Level 0: 10-cell bars; 1: 5-cell bars; 2: no bars; 3: no bars, no reset times.
type Level = 0 | 1 | 2 | 3

function windowSegments(
  label: string,
  w: PoolWindow | null,
  mark: string,
  now: number,
  level: Level,
): Segment[] | null {
  if (!w) return null
  const resetMs = w.resetAt ? Date.parse(w.resetAt) : NaN
  // A window whose reset has passed holds dead numbers.
  if (Number.isFinite(resetMs) && resetMs <= now) return null
  const t = tone(w.usedPercent)
  const out: Segment[] = [{ text: `${label}${mark} `, tone: 'dim' }]
  if (level < 2) {
    const cells = level === 0 ? 10 : 5
    const filled = Math.round((Math.min(100, Math.max(0, w.usedPercent)) * cells) / 100)
    out.push({ text: '█'.repeat(filled), tone: t })
    out.push({ text: `${'░'.repeat(cells - filled)} `, tone: 'dim' })
  }
  out.push({ text: `${w.usedPercent}%`, tone: t })
  if (level < 3 && Number.isFinite(resetMs)) {
    out.push({ text: ` (${formatLeft(resetMs - now)})`, tone: 'dim' })
  }
  return out
}

function accountSegments(account: PoolAccount, proxyOk: boolean, now: number, level: Level): Segment[] {
  const observedMs = account.observedAt ? Date.parse(account.observedAt) : NaN
  const fresh = proxyOk && Number.isFinite(observedMs) && now - observedMs <= STALE_MS
  const mark = fresh ? '' : '~'
  const windows = [
    windowSegments('5h', account.fiveHour, mark, now, level),
    windowSegments('wk', account.weekly, mark, now, level),
  ].filter((w): w is Segment[] => w !== null)
  const out: Segment[] = [{ text: `${account.name} `, tone: 'plain' }]
  if (windows.length === 0) return [...out, { text: 'n/a', tone: 'dim' }]
  windows.forEach((w, i) => {
    if (i > 0) out.push({ text: ' · ', tone: 'dim' })
    out.push(...w)
  })
  return out
}

export function lineWidth(line: Line): number {
  return line.reduce((n, s) => n + [...s.text].length, 0)
}

const HEAD: Segment = { text: 'Pool  ', tone: 'dim' }
const SEPARATOR: Segment = { text: ' │ ', tone: 'dim' }

/**
 * The pool fitted to `columns`, keeping the bars as long as possible: one line
 * with full or half bars; then one line per account with full bars, half bars,
 * no bars, and last without reset times (which may still run past a very
 * narrow width). Bars beat a single line: the band has rows to spare.
 */
export function layoutPool(file: PoolFile, now: number, columns: number): Line[] {
  if (file.accounts.length === 0) return []
  const parts = (level: Level) => file.accounts.map(a => accountSegments(a, file.proxyOk, now, level))
  for (const level of [0, 1] as const) {
    const one: Line = [HEAD]
    parts(level).forEach((p, i) => {
      if (i > 0) one.push(SEPARATOR)
      one.push(...p)
    })
    if (lineWidth(one) <= columns) return [one]
  }
  const indent: Segment = { text: ' '.repeat([...HEAD.text].length), tone: 'dim' }
  let lines: Line[] = []
  for (const level of [0, 1, 2, 3] as const) {
    lines = parts(level).map((p, i) => [i === 0 ? HEAD : indent, ...p])
    if (lines.every(l => lineWidth(l) <= columns)) break
  }
  return lines
}

// ---------------------------------------------------------------------------
// Engine wiring

const TONE_PROPS: Record<Tone, { color?: string; dimColor?: boolean }> = {
  dim: { dimColor: true },
  plain: {},
  ok: { color: 'suggestion' },
  warn: { color: 'warning' },
  critical: { color: 'error' },
}

async function poll($: EngineInterface, file: string): Promise<void> {
  let text: string
  try {
    text = await $.fs.read(file)
  } catch {
    return // not written yet, or the session's ccs already removed it
  }
  const next = parsePool(text)
  // Redraw only when the numbers change, not on every poll.
  const current = await read($, pool)
  if (JSON.stringify(current) !== JSON.stringify(next)) await update($, pool, () => next)
}

export const register: Register = (on, options) => {
  // userConfig `show_row` (default on); off leaves the band to other plugins.
  const showRow = options.show_row !== false

  on('session.start', async ($, e, next) => {
    const file = await $.env.get('CCS_SESSION_POOL_FILE')
    if (file && showRow) {
      void poll($, file)
      $.clock.every(POLL_MS, () => void poll($, file))
    }
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (!showRow || e.props.hasSurvey) return next(e)
    const current = await read($, pool)
    if (!current) return next(e)
    const lines = layoutPool(current, await $.clock.now(), e.props.bodyColumns)
    if (lines.length === 0) return next(e)

    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {lines.map((line, i) => (
          <Box key={`line-${i}`}>
            {line.map((segment, j) => (
              <Text key={`s-${j}`} wrap="truncate-end" {...TONE_PROPS[segment.tone]}>
                {segment.text}
              </Text>
            ))}
          </Box>
        ))}
      </Box>
    )
  })
}
