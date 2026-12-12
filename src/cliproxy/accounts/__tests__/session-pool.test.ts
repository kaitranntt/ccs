import { describe, expect, it } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  POOL_AUTH_PAUSE_MS,
  POOL_MIN_ACCOUNTS,
  prepareSessionPoolFile,
  buildPoolSnapshot,
  createPoolReader,
  poolDisplayName,
  readingFromAuthFile,
  readingFromProbe,
  windowFromSignals,
  type PoolReading,
  type SessionPoolFile,
} from '../session-pool';
import type { ClaudeQuotaResult } from '../../quota/quota-types';
import type { CliproxyManagementAuthFile } from '../../services/stats-fetcher';

const NOW = Date.parse('2026-12-05T01:00:00Z');
const RESET_5H = 1_796_444_400; // 2026-12-05T04:20:00Z
const RESET_7D = 1_796_965_200;

function authFile(
  email: string,
  utilization: { fiveHour?: string; weekly?: string },
  observedAt = '2026-12-05T09:00:00+08:00'
): CliproxyManagementAuthFile {
  const signals: Record<string, string> = {};
  if (utilization.fiveHour !== undefined) {
    signals['Anthropic-Ratelimit-Unified-5h-Utilization'] = utilization.fiveHour;
    signals['Anthropic-Ratelimit-Unified-5h-Reset'] = String(RESET_5H);
  }
  if (utilization.weekly !== undefined) {
    signals['Anthropic-Ratelimit-Unified-7d-Utilization'] = utilization.weekly;
    signals['Anthropic-Ratelimit-Unified-7d-Reset'] = String(RESET_7D);
  }
  return { provider: 'claude', email, quota: { observed_at: observedAt, signals } };
}

function probeResult(weeklyRemaining: number, lastUpdated: number): ClaudeQuotaResult {
  return {
    success: true,
    windows: [],
    lastUpdated,
    coreUsage: {
      fiveHour: null,
      weekly: {
        rateLimitType: 'seven_day',
        label: 'Weekly usage limit',
        remainingPercent: weeklyRemaining,
        resetAt: '2026-12-06T04:00:00.000Z',
        status: 'allowed',
      },
    },
  };
}

const accounts = [
  { id: 'alice@example.test', email: 'alice@example.test', isDefault: false },
  { id: 'bob@example.test', email: 'bob@example.test', nickname: 'work', isDefault: false },
  { id: 'team@example.test', email: 'team@example.test', nickname: 'team', isDefault: true },
  { id: 'old@example.test', email: 'old@example.test', isDefault: false, paused: true },
];

describe('session pool readings', () => {
  it('reads unified rate-limit headers case-insensitively', () => {
    const cases: Array<[Record<string, string>, '5h' | '7d', unknown]> = [
      [
        {
          'anthropic-ratelimit-unified-5h-utilization': '0.08',
          'anthropic-ratelimit-unified-5h-reset': String(RESET_5H),
        },
        '5h',
        { usedPercent: 8, resetAt: '2026-12-05T04:20:00.000Z' },
      ],
      [
        { 'Anthropic-Ratelimit-Unified-7d-Utilization': '0.584' },
        '7d',
        { usedPercent: 58, resetAt: null },
      ],
      [{ 'anthropic-ratelimit-unified-7d-utilization': 'nope' }, '7d', null],
      [{ 'anthropic-ratelimit-unified-7d-utilization': '-1' }, '7d', null],
      [{ 'anthropic-ratelimit-unified-5h-status': 'allowed' }, '5h', null],
    ];
    for (const [signals, window, want] of cases) {
      expect(windowFromSignals(signals, window)).toEqual(want as never);
    }
  });

  it('turns an auth file into a proxy reading, or null without usable headers', () => {
    const reading = readingFromAuthFile(
      authFile('bob@example.test', { fiveHour: '0.11', weekly: '0.58' })
    );
    expect(reading).toEqual({
      fiveHour: { usedPercent: 11, resetAt: '2026-12-05T04:20:00.000Z' },
      weekly: { usedPercent: 58, resetAt: new Date(RESET_7D * 1000).toISOString() },
      observedAtMs: Date.parse('2026-12-05T01:00:00Z'),
      source: 'proxy',
    });
    expect(
      readingFromAuthFile({
        provider: 'claude',
        email: 'x',
        quota: { observed_at: null, signals: {} },
      })
    ).toBeNull();
    expect(readingFromAuthFile({ provider: 'claude', email: 'x' })).toBeNull();
  });

  it('turns a cached probe into a reading', () => {
    expect(readingFromProbe(probeResult(81, NOW - 1000))).toEqual({
      fiveHour: null,
      weekly: { usedPercent: 19, resetAt: '2026-12-06T04:00:00.000Z' },
      observedAtMs: NOW - 1000,
      source: 'probe',
    });
    expect(readingFromProbe(null)).toBeNull();
    expect(readingFromProbe({ ...probeResult(81, NOW), success: false })).toBeNull();
  });

  it('names accounts by nickname, else the email local part', () => {
    expect(poolDisplayName(accounts[0])).toBe('alice');
    expect(poolDisplayName(accounts[1])).toBe('work');
    expect(poolDisplayName({ id: 'plain-id' })).toBe('plain-id');
  });
});

describe('buildPoolSnapshot', () => {
  it('lists active accounts in registry order with the newest reading each', () => {
    const remembered = new Map<string, PoolReading>();
    const snapshot = buildPoolSnapshot({
      accounts,
      authFiles: [
        authFile('ALICE@example.test', { fiveHour: '0.92', weekly: '0.58' }),
        authFile('bob@example.test', { fiveHour: '0.08', weekly: '0.08' }),
        {
          provider: 'claude',
          email: 'team@example.test',
          quota: { observed_at: null, signals: {} },
        },
        { ...authFile('off@example.test', { weekly: '0.5' }), disabled: true },
        { ...authFile('codex@example.test', { weekly: '0.5' }), provider: 'codex' },
      ],
      remembered,
      probe: (id) => (id === 'team@example.test' ? probeResult(81, NOW - 3_600_000) : null),
      proxyOk: true,
      now: NOW,
    });

    expect(snapshot.version).toBe(1);
    expect(snapshot.proxyOk).toBe(true);
    expect(
      snapshot.accounts.map((a) => [
        a.name,
        a.source,
        a.fiveHour?.usedPercent ?? null,
        a.weekly?.usedPercent ?? null,
      ])
    ).toEqual([
      ['alice', 'proxy', 92, 58],
      ['work', 'proxy', 8, 8],
      ['team', 'probe', null, 19],
    ]);
    expect(snapshot.accounts[2].isDefault).toBe(true);
    expect(JSON.stringify(snapshot)).not.toContain('@');
    expect(remembered.size).toBe(2);
  });

  it('keeps the last proxy reading when a later read has no headers, and never goes backwards', () => {
    const remembered = new Map<string, PoolReading>();
    const build = (files: CliproxyManagementAuthFile[] | null) =>
      buildPoolSnapshot({
        accounts: accounts.slice(1, 2),
        authFiles: files,
        remembered,
        probe: () => null,
        proxyOk: files !== null,
        now: NOW,
      });

    build([authFile('bob@example.test', { weekly: '0.30' }, '2026-12-05T01:00:00Z')]);
    // Proxy restarted: listed without headers. Then an older observation arrives.
    expect(
      build([{ provider: 'claude', email: 'bob@example.test' }]).accounts[0].weekly?.usedPercent
    ).toBe(30);
    expect(
      build([authFile('bob@example.test', { weekly: '0.10' }, '2026-12-05T00:00:00Z')]).accounts[0]
        .weekly?.usedPercent
    ).toBe(30);
    // Proxy unreachable: still the last known numbers, flagged by proxyOk.
    const down = build(null);
    expect([down.proxyOk, down.accounts[0].weekly?.usedPercent]).toEqual([false, 30]);
  });

  it('prefers a probe newer than the proxy reading', () => {
    const snapshot = buildPoolSnapshot({
      accounts: accounts.slice(1, 2),
      authFiles: [authFile('bob@example.test', { weekly: '0.30' }, '2026-12-05T00:00:00Z')],
      remembered: new Map(),
      probe: () => probeResult(50, NOW),
      proxyOk: true,
      now: NOW,
    });
    expect([snapshot.accounts[0].source, snapshot.accounts[0].weekly?.usedPercent]).toEqual([
      'probe',
      50,
    ]);
  });
});

describe('createPoolReader', () => {
  function harness(
    responses: Array<{ status: number; files: CliproxyManagementAuthFile[] | null } | null>
  ) {
    let now = NOW;
    let calls = 0;
    const writes: SessionPoolFile[] = [];
    const reader = createPoolReader({
      listAccounts: () => accounts,
      fetchAuthFiles: async () => responses[Math.min(calls++, responses.length - 1)],
      probe: () => null,
      write: (s) => writes.push(s),
      now: () => now,
    });
    return {
      reader,
      writes,
      calls: () => calls,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  it('pauses proxy reads for 30 minutes after a rejected key', async () => {
    const h = harness([
      { status: 401, files: null },
      { status: 200, files: [authFile('bob@example.test', { weekly: '0.2' })] },
    ]);
    await h.reader.refresh();
    expect(h.reader.pausedUntil()).toBe(NOW + POOL_AUTH_PAUSE_MS);
    for (const minutes of [1, 10, 18]) {
      h.advance(minutes * 60_000); // 1, 11, then 29 minutes in
      await h.reader.refresh();
    }
    expect(h.calls()).toBe(1);
    expect(h.writes.at(-1)?.proxyOk).toBe(false);

    h.advance(POOL_AUTH_PAUSE_MS);
    await h.reader.refresh();
    expect(h.calls()).toBe(2);
    expect(h.writes.at(-1)?.proxyOk).toBe(true);
  });

  it('treats 403 like 401 and an unreachable proxy as a soft failure', async () => {
    const banned = harness([{ status: 403, files: null }]);
    await banned.reader.refresh();
    expect(banned.reader.pausedUntil()).toBeGreaterThan(NOW);

    const down = harness([null]);
    await down.reader.refresh();
    await down.reader.refresh();
    expect([down.reader.pausedUntil(), down.calls(), down.writes.at(-1)?.proxyOk]).toEqual([
      0,
      2,
      false,
    ]);
  });

  it('drops a refresh that overlaps one in flight', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    const reader = createPoolReader({
      listAccounts: () => accounts,
      fetchAuthFiles: async () => {
        calls++;
        await gate;
        return { status: 200, files: [] };
      },
      probe: () => null,
      write: () => {},
      now: () => NOW,
    });
    const first = reader.refresh();
    await reader.refresh();
    release();
    await first;
    expect(calls).toBe(1);
  });
});

describe('prepareSessionPoolFile', () => {
  type Entry = { level: string; event: string; message: string; context?: Record<string, unknown> };
  function capture() {
    const entries: Entry[] = [];
    return {
      entries,
      log: {
        info: (event: string, message: string, context?: Record<string, unknown>) =>
          entries.push({ level: 'info', event, message, context }),
        warn: (event: string, message: string, context?: Record<string, unknown>) =>
          entries.push({ level: 'warn', event, message, context }),
      },
    };
  }

  it('logs active, total and needed when too few accounts are active', () => {
    const { entries, log } = capture();
    const ccsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-pool-'));
    const file = prepareSessionPoolFile({
      accounts: [{ paused: false }, { paused: true }, { paused: true }],
      ccsDir,
      log,
    });
    expect(file).toBeNull();
    expect(entries).toHaveLength(1);
    expect(entries[0].event).toBe('session_pool.skipped');
    expect(entries[0].message).toBe('No pool row: 1 of 3 Claude accounts active, 2 needed.');
    expect(entries[0].context).toEqual({
      reason: 'too_few_accounts',
      active: 1,
      total: 3,
      paused: 2,
      needed: POOL_MIN_ACCOUNTS,
    });
    expect(fs.existsSync(path.join(ccsDir, 'cache', 'session-pool'))).toBe(false);
    fs.rmSync(ccsDir, { recursive: true, force: true });
  });

  it('logs the error when the pool folder cannot be created', () => {
    const { entries, log } = capture();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-pool-'));
    const ccsDir = path.join(root, 'not-a-folder');
    fs.writeFileSync(ccsDir, 'x');
    const file = prepareSessionPoolFile({
      accounts: [{ paused: false }, { paused: false }],
      ccsDir,
      log,
    });
    expect(file).toBeNull();
    expect(entries).toHaveLength(1);
    expect(entries[0].level).toBe('warn');
    expect(entries[0].context?.reason).toBe('file_error');
    expect(String(entries[0].context?.error)).not.toBe('');
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('returns the snapshot path and logs nothing when the pool is ready', () => {
    const { entries, log } = capture();
    const ccsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-pool-'));
    const file = prepareSessionPoolFile({
      accounts: [{ paused: false }, { paused: false }, { paused: true }],
      ccsDir,
      log,
      pid: 42,
      now: 1000,
    });
    expect(file).toBe(path.join(ccsDir, 'cache', 'session-pool', '42-1000.json'));
    expect(entries).toHaveLength(0);
    fs.rmSync(ccsDir, { recursive: true, force: true });
  });
});
