import { expect, mock, test } from 'claude-code/testing'
import { formatLeft, formatPool, parsePool } from './register'

const FILE = '/tmp/ccs-pool-test.json'
const NOW = Date.parse('2026-12-05T01:00:00Z')
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString()

function poolFile(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    version: 1,
    updatedAt: at(0),
    proxyOk: true,
    accounts: [
      {
        name: 'alice',
        isDefault: false,
        fiveHour: { usedPercent: 92, resetAt: at(150) },
        weekly: { usedPercent: 58, resetAt: at(6000) },
        observedAt: at(-1),
        source: 'proxy',
      },
      {
        name: 'work',
        isDefault: false,
        fiveHour: { usedPercent: 8, resetAt: at(-5) },
        weekly: { usedPercent: 8, resetAt: at(8000) },
        observedAt: at(-1),
        source: 'proxy',
      },
      {
        name: 'team',
        isDefault: true,
        fiveHour: null,
        weekly: { usedPercent: 19, resetAt: at(1500) },
        observedAt: at(-300),
        source: 'probe',
      },
    ],
    ...overrides,
  })
}

test('formats time left', () => {
  const cases: Array<[number, string]> = [
    [0, 'reset'],
    [-1, 'reset'],
    [59_000, '0m'],
    [50 * 60_000, '50m'],
    [(3 * 60 + 59) * 60_000, '3h'],
    [(4 * 1440 + 7 * 60) * 60_000, '4d 7h'],
  ]
  for (const [ms, want] of cases) expect(formatLeft(ms)).toBe(want)
})

test('formats the pool: resets only when nearly full, expired windows dropped, ~ for old numbers', () => {
  const pool = parsePool(poolFile())
  expect(pool && formatPool(pool, NOW)).toBe(
    'Pool: alice 5h 92% (2h) wk 58% | work wk 8% | team wk 19%~',
  )
  const down = parsePool(poolFile({ proxyOk: false }))
  expect(down && formatPool(down, NOW)).toBe(
    'Pool: alice 5h 92%~ (2h) wk 58%~ | work wk 8%~ | team wk 19%~',
  )
})

test('marks numbers by age, not by source: a fresh probe is not stale, an old proxy reading is', () => {
  const pool = parsePool(
    JSON.stringify({
      version: 1,
      updatedAt: at(0),
      proxyOk: true,
      accounts: [
        { name: 'fresh-probe', isDefault: false, fiveHour: null, weekly: { usedPercent: 10, resetAt: at(900) }, observedAt: at(-1), source: 'probe' },
        { name: 'old-proxy', isDefault: false, fiveHour: null, weekly: { usedPercent: 20, resetAt: at(900) }, observedAt: at(-16), source: 'proxy' },
        { name: 'unknown', isDefault: false, fiveHour: null, weekly: { usedPercent: 30, resetAt: at(900) }, observedAt: null, source: 'none' },
      ],
    }),
  )
  expect(pool && formatPool(pool, NOW)).toBe('Pool: fresh-probe wk 10% | old-proxy wk 20%~ | unknown wk 30%~')
})

test('rejects files it does not understand', () => {
  expect(parsePool('not json')).toBe(null)
  expect(parsePool(JSON.stringify({ version: 2, accounts: [] }))).toBe(null)
  const partial = parsePool(JSON.stringify({ version: 1, proxyOk: true, accounts: [{ name: 'x', fiveHour: 'bad' }] }))
  expect(partial && formatPool(partial, NOW)).toBe(undefined)
})

test('pins the pool line and follows the file as CCS rewrites it', async ($, on) => {
  mock.env(on, { CCS_SESSION_POOL_FILE: FILE })
  const clock = mock.clock(on, { now: NOW })
  let file: string | null = poolFile()
  const statuses: Array<string | undefined> = []

  on('fs.read', (_$, e) => {
    if (e.path !== FILE || file === null) return { deny: 'ENOENT' }
    return { value: file }
  })
  on('ui.status', (_$, e) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  on('session.start', (_$, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(1)
  expect(statuses.at(-1)).toBe('Pool: alice 5h 92% (2h) wk 58% | work wk 8% | team wk 19%~')

  file = poolFile({ accounts: [{ name: 'work', isDefault: false, fiveHour: { usedPercent: 100, resetAt: at(31) }, weekly: null, observedAt: at(0), source: 'proxy' }] })
  await clock.advance(5_000)
  expect(statuses.at(-1)).toBe('Pool: work 5h 100% (30m)')
})

test('does nothing outside a CCS pool session', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on)
  const statuses: Array<string | undefined> = []
  on('ui.status', (_$, e) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(10_000)
  expect(statuses).toEqual([])
})

test('clears its line when the status line option is off', { options: { status_line: false } }, async ($, on) => {
  mock.env(on, { CCS_SESSION_POOL_FILE: FILE })
  const statuses: Array<string | undefined> = []
  on('ui.status', (_$, e) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(statuses).toEqual([undefined])
})
