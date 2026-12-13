/**
 * Session pool: live 5h / weekly usage of every account in the Claude pool,
 * for the bundled ccs-pool Claude Code mod.
 *
 * While an interactive Claude session runs on a Claude pool of two or more
 * active accounts, the CCS parent process reads CLIProxyAPI's auth files every
 * POLL_MS. For each credential the proxy keeps the anthropic-ratelimit-unified-*
 * headers of the last request it served (`quota.signals`), so the numbers are
 * as fresh as the last proxied request and reading them costs no call to
 * Anthropic. An account with no request since the proxy started falls back to
 * the last good usage probe (quota-fetcher-claude's cache), whichever is newer.
 *
 * The snapshot goes to a per-session JSON file (0600; display names only, no
 * emails or secrets) whose path is exported to the child as
 * CCS_SESSION_POOL_FILE. The mod renders it; CCS keeps the secret.
 *
 * CLIProxyAPI bans a client IP for 30 minutes after 5 failed management-key
 * attempts, 127.0.0.1 included, which would also lock out CCS's own
 * management calls. A 401 or 403 therefore pauses this reader for 30 minutes.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { getCcsDir } from '../../utils/config-manager';
import { createLogger } from '../../services/logging';
import { getProviderAccounts } from './account-manager';
import type { AccountInfo } from './types';
import { readClaudeProbeState } from '../quota/quota-fetcher-claude-probe-state';
import type { ClaudeQuotaResult } from '../quota/quota-types';
import {
  fetchCliproxyAuthFilesWithStatus,
  type CliproxyManagementAuthFile,
} from '../services/stats-fetcher';

export const SESSION_POOL_ENV = 'CCS_SESSION_POOL_FILE';
export const POOL_VERSION = 1;
export const POOL_POLL_MS = 10_000;
export const POOL_AUTH_PAUSE_MS = 30 * 60_000;
/** A pool line needs at least this many active (not paused) Claude accounts. */
export const POOL_MIN_ACCOUNTS = 2;
const LEFTOVER_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const logger = createLogger('cliproxy:session-pool');

export interface PoolWindow {
  /** 0-100 (can exceed 100 when the upstream reports overuse). */
  usedPercent: number;
  /** ISO timestamp the window resets, null when unknown. */
  resetAt: string | null;
}

export interface PoolAccountSnapshot {
  /** Nickname, else the email's local part. */
  name: string;
  isDefault: boolean;
  fiveHour: PoolWindow | null;
  weekly: PoolWindow | null;
  /** When these numbers were observed (ISO), null when there are none. */
  observedAt: string | null;
  /** proxy: last proxied request's headers; probe: CCS usage probe cache. */
  source: 'proxy' | 'probe' | 'none';
}

export interface SessionPoolFile {
  version: number;
  updatedAt: string;
  /** False when the last proxy read failed (numbers are the last known). */
  proxyOk: boolean;
  accounts: PoolAccountSnapshot[];
}

/** Numbers for one account from one source, with when they were observed. */
export interface PoolReading {
  fiveHour: PoolWindow | null;
  weekly: PoolWindow | null;
  observedAtMs: number;
  source: 'proxy' | 'probe';
}

/** A proxy reading kept across reads, keyed by its auth file name, with the file's email. */
export interface RememberedReading extends PoolReading {
  email: string;
}

type PoolAccount = Pick<
  AccountInfo,
  'id' | 'email' | 'nickname' | 'isDefault' | 'paused' | 'tokenFile'
>;

function normalizeEmail(email: string | undefined): string {
  return (email ?? '').trim().toLowerCase();
}

function authFileKey(file: CliproxyManagementAuthFile): string {
  const name = path.basename((file.name ?? '').trim());
  if (name) return name;
  const email = normalizeEmail(file.email);
  return email ? `email:${email}` : '';
}

/** Emails held by more than one account; such accounts are only matched by token file. */
function sharedEmails(accounts: PoolAccount[]): Set<string> {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const account of accounts) {
    const email = normalizeEmail(account.email);
    if (!email) continue;
    if (seen.has(email)) shared.add(email);
    seen.add(email);
  }
  return shared;
}

/**
 * The account's remembered proxy reading: by token file first, else by email when no other
 * account shares it and exactly one remembered auth file has it.
 */
function rememberedFor(
  account: PoolAccount,
  remembered: Map<string, RememberedReading>,
  shared: Set<string>
): RememberedReading | undefined {
  const byFile = remembered.get(account.tokenFile);
  if (byFile) return byFile;
  const email = normalizeEmail(account.email);
  if (!email || shared.has(email)) return undefined;
  const matches = [...remembered.values()].filter((r) => r.email === email);
  return matches.length === 1 ? matches[0] : undefined;
}

export function poolDisplayName(account: Pick<AccountInfo, 'id' | 'email' | 'nickname'>): string {
  const nickname = account.nickname?.trim();
  if (nickname) return nickname;
  return (account.email || account.id).split('@')[0] || account.id;
}

function toIso(epochSeconds: number): string | null {
  const ms = epochSeconds * 1000;
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

/** One `anthropic-ratelimit-unified-<window>-*` pair from a header snapshot. */
export function windowFromSignals(
  signals: Record<string, string>,
  window: '5h' | '7d'
): PoolWindow | null {
  const lower = new Map(
    Object.entries(signals).map(([k, v]) => [k.toLowerCase(), String(v).trim()])
  );
  const raw = lower.get(`anthropic-ratelimit-unified-${window}-utilization`);
  if (raw === undefined || raw === '') return null;
  const utilization = Number(raw);
  if (!Number.isFinite(utilization) || utilization < 0) return null;
  const reset = Number(lower.get(`anthropic-ratelimit-unified-${window}-reset`));
  return {
    usedPercent: Math.round(utilization * 100),
    resetAt: Number.isFinite(reset) && reset > 0 ? toIso(reset) : null,
  };
}

/** The proxy's header snapshot for one credential, or null without usable headers. */
export function readingFromAuthFile(file: CliproxyManagementAuthFile): PoolReading | null {
  const signals = file.quota?.signals;
  const observedAtMs = Date.parse(file.quota?.observed_at ?? '');
  if (!signals || !Number.isFinite(observedAtMs)) return null;
  const fiveHour = windowFromSignals(signals, '5h');
  const weekly = windowFromSignals(signals, '7d');
  if (!fiveHour && !weekly) return null;
  return { fiveHour, weekly, observedAtMs, source: 'proxy' };
}

/** The last good usage probe CCS cached for an account, or null. */
export function readingFromProbe(result: ClaudeQuotaResult | null): PoolReading | null {
  if (!result?.success || !result.coreUsage || !Number.isFinite(result.lastUpdated)) return null;
  const toWindow = (w: { remainingPercent: number; resetAt: string | null } | null) =>
    w && Number.isFinite(w.remainingPercent)
      ? { usedPercent: Math.round(100 - w.remainingPercent), resetAt: w.resetAt }
      : null;
  const fiveHour = toWindow(result.coreUsage.fiveHour);
  const weekly = toWindow(result.coreUsage.weekly);
  if (!fiveHour && !weekly) return null;
  return { fiveHour, weekly, observedAtMs: result.lastUpdated, source: 'probe' };
}

/**
 * Build the snapshot: active accounts in registry order, each with the newest
 * of its proxy reading (this read or a remembered one) and its probe cache.
 * `remembered` is updated in place with this read's proxy readings.
 */
export function buildPoolSnapshot(input: {
  accounts: PoolAccount[];
  authFiles: CliproxyManagementAuthFile[] | null;
  remembered: Map<string, RememberedReading>;
  probe: (accountId: string) => ClaudeQuotaResult | null;
  proxyOk: boolean;
  now: number;
}): SessionPoolFile {
  for (const file of input.authFiles ?? []) {
    if ((file.provider ?? '').toLowerCase() !== 'claude' || file.disabled) continue;
    const key = authFileKey(file);
    const reading = readingFromAuthFile(file);
    if (!key || !reading) continue;
    const previous = input.remembered.get(key);
    if (!previous || reading.observedAtMs >= previous.observedAtMs) {
      input.remembered.set(key, { ...reading, email: normalizeEmail(file.email) });
    }
  }

  const shared = sharedEmails(input.accounts);
  const accounts = input.accounts
    .filter((account) => !account.paused)
    .map((account): PoolAccountSnapshot => {
      const candidates = [
        rememberedFor(account, input.remembered, shared),
        readingFromProbe(input.probe(account.id)),
      ].filter((r): r is PoolReading => !!r);
      const best = candidates.sort((a, b) => b.observedAtMs - a.observedAtMs)[0];
      return {
        name: poolDisplayName(account),
        isDefault: account.isDefault,
        fiveHour: best?.fiveHour ?? null,
        weekly: best?.weekly ?? null,
        observedAt: best ? new Date(best.observedAtMs).toISOString() : null,
        source: best?.source ?? 'none',
      };
    });

  return {
    version: POOL_VERSION,
    updatedAt: new Date(input.now).toISOString(),
    proxyOk: input.proxyOk,
    accounts,
  };
}

export interface PoolReaderDeps {
  listAccounts: () => PoolAccount[];
  fetchAuthFiles: () => Promise<{
    status: number;
    files: CliproxyManagementAuthFile[] | null;
  } | null>;
  probe: (accountId: string) => ClaudeQuotaResult | null;
  write: (snapshot: SessionPoolFile) => void;
  now: () => number;
}

/**
 * One reader per session: `refresh()` reads the proxy (unless paused after a
 * rejected key) and writes a snapshot. Overlapping calls are dropped.
 */
export function createPoolReader(deps: PoolReaderDeps): {
  refresh: () => Promise<void>;
  pausedUntil: () => number;
} {
  const remembered = new Map<string, RememberedReading>();
  let pausedUntil = 0;
  let inFlight = false;

  async function refresh(): Promise<void> {
    if (inFlight) return;
    inFlight = true;
    try {
      let files: CliproxyManagementAuthFile[] | null = null;
      let proxyOk = false;
      if (deps.now() >= pausedUntil) {
        const result = await deps.fetchAuthFiles().catch(() => null);
        if (result && (result.status === 401 || result.status === 403)) {
          pausedUntil = deps.now() + POOL_AUTH_PAUSE_MS;
        } else if (result?.files) {
          files = result.files;
          proxyOk = true;
        }
      }
      deps.write(
        buildPoolSnapshot({
          accounts: deps.listAccounts(),
          authFiles: files,
          remembered,
          probe: deps.probe,
          proxyOk,
          now: deps.now(),
        })
      );
    } finally {
      inFlight = false;
    }
  }

  return { refresh, pausedUntil: () => pausedUntil };
}

function removeQuietly(file: string): void {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // ignore
  }
}

/** Best effort: on failure the temp file is removed and the next refresh writes again. */
export function writePoolFile(file: string, snapshot: SessionPoolFile): void {
  const tmp = `${file}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(snapshot), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    removeQuietly(tmp);
  }
}

/** Files a killed CCS process never removed; anything a day old is dead. */
function removeLeftoverPoolFiles(dir: string): void {
  const cutoff = Date.now() - LEFTOVER_MAX_AGE_MS;
  try {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      try {
        if (fs.statSync(file).mtimeMs < cutoff) fs.rmSync(file, { force: true });
      } catch {
        // raced with another CCS process; ignore
      }
    }
  } catch {
    // ignore
  }
}

let active: { file: string; timer: ReturnType<typeof setInterval> } | null = null;

export interface SessionPoolFileDeps {
  accounts: Pick<AccountInfo, 'paused'>[];
  ccsDir: string;
  log: {
    info(event: string, message: string, context?: Record<string, unknown>): void;
    warn(event: string, message: string, context?: Record<string, unknown>): void;
  };
  pid?: number;
  now?: number;
}

/**
 * The snapshot file a session's pool line reads, or null when there is no pool line: fewer than
 * POOL_MIN_ACCOUNTS active accounts, or the file's folder can't be made. Each skip is logged with
 * its reason, since the session only shows a missing row.
 */
export function prepareSessionPoolFile(deps: SessionPoolFileDeps): string | null {
  const total = deps.accounts.length;
  const activeCount = deps.accounts.filter((a) => !a.paused).length;
  if (activeCount < POOL_MIN_ACCOUNTS) {
    deps.log.info(
      'session_pool.skipped',
      `No pool row: ${activeCount} of ${total} Claude accounts active, ${POOL_MIN_ACCOUNTS} needed.`,
      {
        reason: 'too_few_accounts',
        active: activeCount,
        total,
        paused: total - activeCount,
        needed: POOL_MIN_ACCOUNTS,
      }
    );
    return null;
  }
  const dir = path.join(deps.ccsDir, 'cache', 'session-pool');
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (err) {
    deps.log.warn(
      'session_pool.skipped',
      `No pool row: can't create ${dir} (${(err as Error).message}).`,
      { reason: 'file_error', dir, error: (err as Error).message }
    );
    return null;
  }
  removeLeftoverPoolFiles(dir);
  return path.join(dir, `${deps.pid ?? process.pid}-${deps.now ?? Date.now()}.json`);
}

/**
 * Start the pool reader for an interactive Claude session. Returns the file
 * path to export as CCS_SESSION_POOL_FILE, or null when there is no pool line
 * (`prepareSessionPoolFile` logs why).
 */
export function beginSessionPool(options: { port?: number } = {}): string | null {
  if (active) return active.file;
  const listAccounts = () => getProviderAccounts('claude');
  try {
    const file = prepareSessionPoolFile({
      accounts: listAccounts(),
      ccsDir: getCcsDir(),
      log: logger,
    });
    if (!file) return null;
    const reader = createPoolReader({
      listAccounts,
      fetchAuthFiles: () => fetchCliproxyAuthFilesWithStatus(options.port),
      probe: (accountId) => readClaudeProbeState(accountId).lastGood,
      // A read still in flight when the session ends must not recreate the file.
      write: (snapshot) => {
        if (active?.file === file) writePoolFile(file, snapshot);
      },
      now: Date.now,
    });
    const timer = setInterval(() => void reader.refresh(), POOL_POLL_MS);
    timer.unref();
    active = { file, timer };
    void reader.refresh();
    return file;
  } catch (err) {
    logger.warn('session_pool.skipped', `No pool row: ${(err as Error).message}`, {
      reason: 'error',
      error: (err as Error).message,
    });
    return null;
  }
}

/** The child exited: stop reading and remove the snapshot file and any temp file. */
export function endSessionPool(): void {
  const current = active;
  active = null;
  if (!current) return;
  clearInterval(current.timer);
  removeQuietly(current.file);
  removeQuietly(`${current.file}.tmp`);
}
