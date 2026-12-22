import type { CommandRunInput, On, RenderElement } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import { formatLeft, formatLeftShort, layoutPool, lineWidth, parsePool, type Line } from './register'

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

const text = (line: Line) => line.map(s => s.text).join('')
const lines = (columns: number, json = poolFile()) => layoutPool(parsePool(json)!, NOW, columns)
const lineAt = (out: Line[], index = 0): Line => {
  const line = out[index]
  if (!line) throw new Error(`no line ${index} in ${out.length}`)
  return line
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

test('one line with full bars when it fits; expired windows dropped; ~ for old numbers', () => {
  const out = lines(200)
  expect(out.map(text)).toEqual([
    'Pool  alice 5h █████████░ 92% (2h) · wk ██████░░░░ 58% (4d 4h) │ work wk █░░░░░░░░░ 8% (5d 13h) │ team wk~ ██░░░░░░░░ 19% (1d 1h)',
  ])
  // Bar colors follow the share used: critical from 90%, warning from 75%.
  const tones = lineAt(out).filter(s => s.text.includes('█')).map(s => s.tone)
  expect(tones).toEqual(['critical', 'ok', 'ok', 'ok'])
})

test('bar tones switch at 75% (warning) and 90% (critical)', () => {
  const account = (name: string, usedPercent: number) => ({
    name,
    isDefault: false,
    fiveHour: null,
    weekly: { usedPercent, resetAt: at(600) },
    observedAt: at(-1),
    source: 'proxy',
  })
  const json = poolFile({
    accounts: [account('a', 74), account('b', 75), account('c', 89), account('d', 90)],
  })
  const tones = lineAt(lines(500, json)).filter(s => /^\d+%$/.test(s.text)).map(s => [s.text, s.tone])
  expect(tones).toEqual([
    ['74%', 'ok'],
    ['75%', 'warn'],
    ['89%', 'warn'],
    ['90%', 'critical'],
  ])
})

test('narrows step by step, keeping bars as long as possible', () => {
  const full = lineWidth(lineAt(lines(500)))
  const cases: Array<[number, number, string]> = [
    [full, 1, '5h █████████░ 92%'],
    [full - 1, 1, '5h █████ 92%'],
    [100, 3, 'alice 5h █████████░ 92% (2h) · wk ██████░░░░ 58%'],
    [62, 3, '5h █████████░ 92%'],
    [52, 3, '5h █████ 92% (2h) · wk ███░░ 58% (4d 4h)'],
    [50, 3, '5h █████ 92% (2h) wk ███░░ 58% (4d 4h)'],
    [47, 3, '5h █████ 92% (2h) wk ███░░ 58% (4d)'],
    [40, 3, '5h 92% (2h) · wk 58% (4d 4h)'],
    [35, 3, '5h 92% (2h) wk 58% (4d)'],
    [20, 3, 'alice 5h 92% wk 58%'],
  ]
  for (const [columns, count, contains] of cases) {
    const out = lines(columns)
    expect(out.length).toBe(count)
    expect(text(lineAt(out))).toContain(contains)
    if (columns >= 35) expect(out.every(l => lineWidth(l) <= columns)).toBe(true)
  }
  expect(text(lineAt(lines(62), 1)).startsWith('      work ')).toBe(true)
})

test('a 62-column terminal (57 body columns) keeps half bars and reset times for a long name', () => {
  const json = poolFile({
    accounts: [
      { name: 'alice.wonder', isDefault: false, fiveHour: { usedPercent: 29, resetAt: at(90) }, weekly: { usedPercent: 61, resetAt: at(6300) }, observedAt: at(-1), source: 'proxy' },
      { name: 'work', isDefault: false, fiveHour: { usedPercent: 27, resetAt: at(90) }, weekly: { usedPercent: 11, resetAt: at(8900) }, observedAt: at(-1), source: 'proxy' },
      { name: 'team', isDefault: true, fiveHour: null, weekly: { usedPercent: 19, resetAt: at(1500) }, observedAt: at(-300), source: 'probe' },
    ],
  })
  const out = lines(57, json)
  expect(out.map(text)).toEqual([
    'Pool  alice.wonder 5h █░░░░ 29% (1h) wk ███░░ 61% (4d 9h)',
    '      work 5h █░░░░ 27% (1h) wk █░░░░ 11% (6d 4h)',
    '      team wk~ █░░░░ 19% (1d 1h)',
  ])
  expect(out.every(l => lineWidth(l) <= 57)).toBe(true)
})

test('short reset times keep the largest unit', () => {
  const cases: Array<[number, string]> = [
    [0, 'reset'],
    [50 * 60_000, '50m'],
    [(3 * 60 + 59) * 60_000, '3h'],
    [(4 * 1440 + 23 * 60) * 60_000, '4d'],
  ]
  for (const [ms, want] of cases) expect(formatLeftShort(ms)).toBe(want)
})

test('a failed proxy read marks everything stale', () => {
  const out = lines(500, poolFile({ proxyOk: false }))
  expect(text(lineAt(out))).toContain('alice 5h~')
  expect(text(lineAt(out))).toContain('work wk~')
})

test('rejects files it does not understand', () => {
  expect(parsePool('not json')).toBe(null)
  expect(parsePool(JSON.stringify({ version: 2, accounts: [] }))).toBe(null)
  const partial = parsePool(JSON.stringify({ version: 1, proxyOk: true, accounts: [{ name: 'x', fiveHour: 'bad' }] }))
  expect(partial && layoutPool(partial, NOW, 80)).toEqual([])
})

const BAND = { plugin: 'ccs-pool', surface: 'terminal', component: 'AbovePrompt' } as const
const bandProps = (bodyColumns: number) => ({
  hasSurvey: false,
  isCollapsed: false,
  isWorking: false,
  maxRows: 10,
  bodyColumns,
  scroll: { offset: 0, bodyRows: 9, contentRows: 0 },
  view: {},
})
const poolCommand = (args: string): CommandRunInput => ({
  command: 'ccs-pool',
  args,
  origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 120 },
})

/** Answers what a pool session asks of the engine; `store` stands for $.store across sessions. */
function poolSession(on: On, store: Record<string, unknown>, file: () => string) {
  mock.env(on, { CCS_SESSION_POOL_FILE: FILE })
  on('fs.read', (_$, e) => (e.path === FILE ? { value: file() } : { deny: 'ENOENT' }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  on('store.get', (_$, e) => ({ value: store[e.key] }))
  on('store.set', (_$, e) => {
    store[e.key] = e.value
    return { value: undefined }
  })
}

test('draws the row above the prompt and follows the file as CCS rewrites it', async ($, on) => {
  let file = poolFile()
  poolSession(on, {}, () => file)
  const clock = mock.clock(on, { now: NOW })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(1)
  const ui = await $.ui.mount({ ...BAND, props: bandProps(200) })
  expect((await ui.find({ key: 'line-0' }))?.text).toContain('alice 5h █████████░ 92% (2h)')

  file = poolFile({
    accounts: [{ name: 'work', isDefault: false, fiveHour: { usedPercent: 100, resetAt: at(31) }, weekly: null, observedAt: at(0), source: 'proxy' }],
  })
  await clock.advance(5_000)
  await ui.redraw(bandProps(200))
  expect((await ui.find({ key: 'line-0' }))?.text).toBe('Pool  work 5h ██████████ 100% (30m)')

  await ui.redraw(bandProps(25))
  expect((await ui.find({ key: 'line-0' }))?.text).toBe('Pool  work 5h 100% (30m)')
  await ui.unmount()
})

test('keeps the rows of mods beneath it in the band, such as cache-tax keepwarm', async ($, on) => {
  poolSession(on, {}, () => poolFile())
  const clock = mock.clock(on, { now: NOW })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(1)
  const ui = await $.ui.mount({ ...BAND, props: bandProps(200) })
  expect((await ui.find({ key: 'line-0' }))?.text).toContain('alice 5h')
  expect(await ui.keepsBeneath()).toBe(true)

  await $.command.run(poolCommand('hide'))
  await ui.redraw(bandProps(200))
  expect(await ui.find({ key: 'line-0' })).toBeUndefined()
  expect(await ui.keepsBeneath()).toBe(true)
  await ui.unmount()
})

test('/ccs-pool hide hides the row and remembers it; /ccs-pool show brings it back', async ($, on) => {
  const store: Record<string, unknown> = {}
  poolSession(on, store, () => poolFile())
  const clock = mock.clock(on, { now: NOW })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(1)
  const ui = await $.ui.mount({ ...BAND, props: bandProps(200) })
  expect(await ui.find({ key: 'line-0' })).toBeDefined()

  const hid = await $.command.run(poolCommand('hide'))
  expect(hid.text).toContain('Pool row hidden')
  expect(hid.isTextDisplayOnly).toBe(true)
  expect(store.hidden).toBe(true)
  await ui.redraw(bandProps(200))
  expect(await ui.find({ key: 'line-0' })).toBeUndefined()

  const status = await $.command.run(poolCommand(''))
  expect(status.text).toContain('Pool row is hidden')

  const shown = await $.command.run(poolCommand(' SHOW '))
  expect(shown.text).toContain('Pool row shown')
  expect(store.hidden).toBe(false)
  await ui.redraw(bandProps(200))
  expect(await ui.find({ key: 'line-0' })).toBeDefined()
  await ui.unmount()
})

test('a new session starts hidden when the last choice was /ccs-pool hide', async ($, on) => {
  poolSession(on, { hidden: true }, () => poolFile())
  const clock = mock.clock(on, { now: NOW })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(1)
  const ui = await $.ui.mount({ ...BAND, props: bandProps(200) })
  expect(await ui.find({ key: 'line-0' })).toBeUndefined()
  await ui.unmount()
})

test('yields to a survey and draws nothing outside a CCS pool session', async ($, on) => {
  mock.env(on, {})
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, props: bandProps(120) })
  expect(await ui.find({ key: 'line-0' })).toBeUndefined()
  await ui.unmount()
})

test('draws nothing when the row is turned off', { options: { show_row: false } }, async ($, on) => {
  mock.env(on, { CCS_SESSION_POOL_FILE: FILE })
  const clock = mock.clock(on, { now: NOW })
  on('fs.read', () => ({ value: poolFile() }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(10_000)
  const ui = await $.ui.mount({ ...BAND, props: bandProps(120) })
  expect(await ui.find({ key: 'line-0' })).toBeUndefined()
  await ui.unmount()
})

const LIST = { plugin: 'ccs-pool', surface: 'terminal', component: 'AbovePromptList' } as const
const row = (plugin: string, text: string): { plugin: string; tree: RenderElement } => ({
  plugin,
  tree: { type: 'Text', props: {}, children: [text] },
})
const listProps = (rows: ReturnType<typeof row>[]) => ({
  rows,
  hasSurvey: false,
  isCollapsed: false,
  isWorking: false,
  maxRows: 10,
  bodyColumns: 120,
  scroll: { offset: 0, bodyRows: 9, contentRows: 0 },
  view: {},
})
/** Every Text in the drawn band, top to bottom. */
async function bandTexts(ui: { drawn: () => Promise<unknown> }) {
  const out: string[] = []
  const walk = (node: unknown) => {
    if (!node || typeof node !== 'object') return
    const el = node as { type?: string; children?: unknown }
    const kids = el.children
    const list = Array.isArray(kids) ? kids : kids === undefined ? [] : [kids]
    if (el.type === 'Text') out.push(list.filter(k => typeof k === 'string').join(''))
    list.forEach(walk)
  }
  walk(await ui.drawn())
  return out.filter(t => t.length > 0)
}

test('moves the pool row below every other row in the band', async ($, on) => {
  mock.env(on, {})
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({
    ...LIST,
    props: listProps([row('ccs-pool', 'pool row'), row('cache-tax', 'cache-tax row'), row('other', 'other row')]),
  })
  expect(await bandTexts(ui)).toEqual(['cache-tax row', 'other row', 'pool row'])

  await ui.redraw(listProps([row('cache-tax', 'cache-tax row')]))
  expect(await bandTexts(ui)).toEqual(['cache-tax row'])
  await ui.unmount()
})
