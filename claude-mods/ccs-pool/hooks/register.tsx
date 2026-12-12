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

// `/ccs-pool hide` and `/ccs-pool show`: the choice lives in $.store, which
// outlives the session, so new sessions start the way the person left it.
// Claude Code gives a mod no way to fold the band itself (its fold state is
// read-only to plugins), so hidden means the mod draws no row at all.
const hidden = atom({ plugin: 'ccs-pool', key: 'hidden' } as const, false)
const HIDDEN_KEY = 'hidden'
const PLUGIN = 'ccs-pool'
const COMMAND = 'ccs-pool'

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

/** Shortest time left: the largest unit only ("4d", "3h", "50m"), or "reset". */
export function formatLeftShort(ms: number): string {
  if (ms <= 0) return 'reset'
  const minutes = Math.floor(ms / 60_000)
  if (minutes >= 1440) return `${Math.floor(minutes / 1440)}d`
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h`
  return `${minutes}m`
}

function tone(percent: number): Tone {
  return percent >= 90 ? 'critical' : percent >= 75 ? 'warn' : 'ok'
}

/** How much one layout step shows: bar cells, reset times, and the gap between 5h and wk. */
type Style = { cells: 10 | 5 | 0; resets: 'full' | 'short' | 'none'; gap: ' · ' | ' ' }

const DOT = ' \u00b7 ' as const

/** Steps for a single line: the pool fits on one line only with bars. */
const ONE_LINE: readonly Style[] = [
  { cells: 10, resets: 'full', gap: DOT },
  { cells: 5, resets: 'full', gap: DOT },
]

/**
 * Steps for one account per line, from most to least: full bars, half bars,
 * half bars with a tighter gap, half bars with short reset times, then no
 * bars, and last no reset times (which may still run past a very narrow width).
 */
const PER_ACCOUNT: readonly Style[] = [
  { cells: 10, resets: 'full', gap: DOT },
  { cells: 5, resets: 'full', gap: DOT },
  { cells: 5, resets: 'full', gap: ' ' },
  { cells: 5, resets: 'short', gap: ' ' },
  { cells: 0, resets: 'full', gap: DOT },
  { cells: 0, resets: 'short', gap: ' ' },
  { cells: 0, resets: 'none', gap: ' ' },
]

function windowSegments(
  label: string,
  w: PoolWindow | null,
  mark: string,
  now: number,
  style: Style,
): Segment[] | null {
  if (!w) return null
  const resetMs = w.resetAt ? Date.parse(w.resetAt) : NaN
  // A window whose reset has passed holds dead numbers.
  if (Number.isFinite(resetMs) && resetMs <= now) return null
  const t = tone(w.usedPercent)
  const out: Segment[] = [{ text: `${label}${mark} `, tone: 'dim' }]
  if (style.cells > 0) {
    const filled = Math.round((Math.min(100, Math.max(0, w.usedPercent)) * style.cells) / 100)
    out.push({ text: '\u2588'.repeat(filled), tone: t })
    out.push({ text: `${'\u2591'.repeat(style.cells - filled)} `, tone: 'dim' })
  }
  out.push({ text: `${w.usedPercent}%`, tone: t })
  if (style.resets !== 'none' && Number.isFinite(resetMs)) {
    const left = style.resets === 'full' ? formatLeft(resetMs - now) : formatLeftShort(resetMs - now)
    out.push({ text: ` (${left})`, tone: 'dim' })
  }
  return out
}

function accountSegments(account: PoolAccount, proxyOk: boolean, now: number, style: Style): Segment[] {
  const observedMs = account.observedAt ? Date.parse(account.observedAt) : NaN
  const fresh = proxyOk && Number.isFinite(observedMs) && now - observedMs <= STALE_MS
  const mark = fresh ? '' : '~'
  const windows = [
    windowSegments('5h', account.fiveHour, mark, now, style),
    windowSegments('wk', account.weekly, mark, now, style),
  ].filter((w): w is Segment[] => w !== null)
  const out: Segment[] = [{ text: `${account.name} `, tone: 'plain' }]
  if (windows.length === 0) return [...out, { text: 'n/a', tone: 'dim' }]
  windows.forEach((w, i) => {
    if (i > 0) out.push({ text: style.gap, tone: 'dim' })
    out.push(...w)
  })
  return out
}

export function lineWidth(line: Line): number {
  return line.reduce((n, s) => n + [...s.text].length, 0)
}

const HEAD: Segment = { text: 'Pool  ', tone: 'dim' }
const SEPARATOR: Segment = { text: ' \u2502 ', tone: 'dim' }

/**
 * The pool fitted to `columns`, keeping the bars as long as possible: one line
 * with full or half bars, else one line per account through PER_ACCOUNT's
 * steps. Bars beat a single line: the band has rows to spare.
 */
export function layoutPool(file: PoolFile, now: number, columns: number): Line[] {
  if (file.accounts.length === 0) return []
  const parts = (style: Style) => file.accounts.map(a => accountSegments(a, file.proxyOk, now, style))
  for (const style of ONE_LINE) {
    const one: Line = [HEAD]
    parts(style).forEach((p, i) => {
      if (i > 0) one.push(SEPARATOR)
      one.push(...p)
    })
    if (lineWidth(one) <= columns) return [one]
  }
  const indent: Segment = { text: ' '.repeat([...HEAD.text].length), tone: 'dim' }
  let lines: Line[] = []
  for (const style of PER_ACCOUNT) {
    lines = parts(style).map((p, i) => [i === 0 ? HEAD : indent, ...p])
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
      const stored = (await $.store.get(HIDDEN_KEY)) === true
      await update($, hidden, () => stored)
      await $.command.register({
        name: COMMAND,
        description: 'Show or hide the Claude pool usage row (remembered for new sessions)',
        argumentHint: 'show | hide',
      })
      void poll($, file)
      $.clock.every(POLL_MS, () => void poll($, file))
    }
    return next(e)
  })

  on('command.run', { command: COMMAND }, async ($, e) => {
    const arg = (e.args ?? '').trim().toLowerCase()
    if (arg === 'hide' || arg === 'show') {
      const isHidden = arg === 'hide'
      await $.store.set(HIDDEN_KEY, isHidden)
      await update($, hidden, () => isHidden)
      return {
        text: isHidden
          ? 'Pool row hidden. New ccs claude sessions start hidden too; /ccs-pool show brings it back.'
          : 'Pool row shown, in this and new ccs claude sessions.',
        isTextDisplayOnly: true,
      }
    }
    const isHidden = await read($, hidden)
    return {
      text: `Pool row is ${isHidden ? 'hidden' : 'shown'}. Use /ccs-pool show or /ccs-pool hide (remembered for new sessions).`,
      isTextDisplayOnly: true,
    }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // Draw what is beneath first and keep it: other mods (cache-tax, for one)
    // share this band, and returning without it would hide their rows.
    const rest = await next(e)
    if (!showRow || e.props.hasSurvey || (await read($, hidden))) return rest
    const current = await read($, pool)
    if (!current) return rest
    const lines = layoutPool(current, await $.clock.now(), e.props.bodyColumns)
    if (lines.length === 0) return rest

    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {rest}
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

  // Keep the pool row last in the band, under every other mod's row (cache-tax's
  // keepwarm row, for one), whatever order the plugins loaded in. Rows are only
  // moved, never copied or changed: the engine refuses a rewrite that alters one.
  on('ui.render', { component: 'AbovePromptList' }, ($, e, next) => {
    const rows = e.props.rows
    const mine = rows.filter(row => row.plugin === PLUGIN)
    if (mine.length === 0 || rows[rows.length - 1]?.plugin === PLUGIN) return next(e)
    const others = rows.filter(row => row.plugin !== PLUGIN)
    return next({ ...e, props: { ...e.props, rows: [...others, ...mine] } })
  })
}
