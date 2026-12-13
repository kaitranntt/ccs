/**
 * Tests for claude-launcher.ts — Phase 09
 *
 * Verifies:
 * - spawn called with expected args and env
 * - Windows shell escaping path
 * - Cleanup handlers registered (setupCleanupHandlers called)
 *
 * Strategy: mock child_process.spawn and all side-effectful dependencies so
 * no real processes are started.
 */

import { describe, expect, it, jest, beforeEach, afterEach, mock } from 'bun:test';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ChildProcess } from 'child_process';
import type { CLIProxyProvider, ExecutorConfig } from '../../types';
import type { ClaudeLaunchContext } from '../claude-launcher';
import type { WebSearchLaunchState } from '../../../utils/websearch-manager';

// ── Spawn mock ────────────────────────────────────────────────────────────────

const mockSpawnResult = {
  pid: 42,
  on: jest.fn(),
  stdout: null,
  stderr: null,
} as unknown as ChildProcess;

const mockSpawn = jest.fn().mockReturnValue(mockSpawnResult);

mock.module('child_process', () => ({
  spawn: mockSpawn,
}));

// ── Dependency mocks ──────────────────────────────────────────────────────────

const mockEscapeShellArg = jest.fn((s: string) => `"${s}"`);
const mockGetWindowsEscapedCommandShell = jest.fn().mockReturnValue('cmd.exe');

mock.module('../../../utils/shell-executor', () => ({
  escapeShellArg: mockEscapeShellArg,
  getWindowsEscapedCommandShell: mockGetWindowsEscapedCommandShell,
}));

mock.module('../../config/config-generator', () => ({
  getProviderSettingsPath: jest.fn().mockReturnValue('/fake/.ccs/settings/gemini.json'),
  CLIPROXY_DEFAULT_PORT: 8317,
  generateConfig: jest.fn(),
  getProviderConfig: jest.fn(),
}));

mock.module('../../../utils/websearch-manager', () => ({
  appendThirdPartyWebSearchToolArgs: (args: string[], enabled = true, native = false) =>
    native
      ? args
      : enabled
        ? [...args, '--append-system-prompt', 'CCS WebSearch steering']
        : [...args, '--disallowedTools', 'WebSearch'],
  createWebSearchTraceContext: jest.fn().mockReturnValue({}),
  ensureWebSearchMcpOrThrow: jest.fn(),
  displayWebSearchStatus: jest.fn(),
  getWebSearchHookEnv: jest.fn().mockReturnValue({}),
}));

mock.module('../../../utils/image-analysis/claude-tool-args', () => ({
  appendThirdPartyImageAnalysisToolArgs: (args: string[]) => [...args, '--mcp-image-analysis'],
}));

mock.module('../../../utils/browser', () => ({
  appendBrowserToolArgs: (args: string[]) => [...args, '--browser'],
}));

const mockGetProviderAccounts = jest.fn().mockReturnValue([]);
mock.module('../../accounts/account-manager', () => ({
  getDefaultAccount: jest.fn().mockReturnValue(null),
  getProviderAccounts: mockGetProviderAccounts,
}));

const mockSetupCleanupHandlers = jest.fn();
mock.module('../session-bridge', () => ({
  setupCleanupHandlers: mockSetupCleanupHandlers,
  checkOrJoinProxy: jest.fn(),
  registerProxySession: jest.fn(),
}));

const mockResolveRuntimeQuotaMonitorProviders = jest.fn().mockReturnValue([]);
mock.module('../account-resolution', () => ({
  resolveRuntimeQuotaMonitorProviders: mockResolveRuntimeQuotaMonitorProviders,
  resolveAccounts: jest.fn(),
}));

// Dynamic import for quota-manager
mock.module('../../quota/quota-manager', () => ({
  startQuotaMonitor: jest.fn(),
  stopQuotaMonitor: jest.fn(),
}));

const mockCleanupLaunchSettings = jest.fn();
const mockPrepareLaunchSettings = jest.fn().mockReturnValue({
  settingsPath: '/tmp/fake-settings-overlay.json',
  cleanup: mockCleanupLaunchSettings,
});

mock.module('../launch-settings', () => ({
  prepareLaunchSettings: mockPrepareLaunchSettings,
}));

// ── Subject under test ────────────────────────────────────────────────────────

import { launchClaude } from '../claude-launcher';
import {
  MIN_CLAUDE_MODS_VERSION,
  SESSION_NOTICES_MOD,
  SESSION_POOL_MOD,
  getCachedClaudeCliVersion,
} from '../claude-mods';
import { SESSION_NOTICES_ENV, endSessionNotices } from '../../accounts/session-notices';
import { SESSION_POOL_ENV, endSessionPool } from '../../accounts/session-pool';
import { getCcsDir } from '../../../utils/config-manager';

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeCfg(overrides: Partial<ExecutorConfig> = {}): ExecutorConfig {
  return {
    port: 8317,
    timeout: 5000,
    verbose: false,
    pollInterval: 100,
    ...overrides,
  } as ExecutorConfig;
}

function baseContext(overrides: Partial<ClaudeLaunchContext> = {}): ClaudeLaunchContext {
  return {
    claudeCli: '/usr/local/bin/claude',
    claudeArgs: ['chat', '--model', 'gemini-2.5-pro'],
    env: { ANTHROPIC_BASE_URL: 'http://localhost:8317' } as NodeJS.ProcessEnv,
    cfg: makeCfg(),
    provider: 'gemini' as const,
    compositeProviders: [] as CLIProxyProvider[],
    skipLocalAuth: true,
    sessionId: undefined,
    imageAnalysisMcpReady: false,
    webSearchLaunch: {
      config: { enabled: true },
      enabled: true,
      native: false,
      hookEnv: { CCS_WEBSEARCH_ENABLED: '1' },
    } as unknown as WebSearchLaunchState,
    browserRuntimeEnv: undefined,
    inheritedClaudeConfigDir: undefined,
    codexReasoningProxy: null,
    toolSanitizationProxy: null,
    httpsTunnel: null,
    verbose: false,
    ...overrides,
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('launchClaude', () => {
  beforeEach(() => {
    mockSpawn.mockClear();
    mockSetupCleanupHandlers.mockClear();
    mockEscapeShellArg.mockClear();
    mockCleanupLaunchSettings.mockClear();
    mockPrepareLaunchSettings.mockClear();
    mockPrepareLaunchSettings.mockReturnValue({
      settingsPath: '/tmp/fake-settings-overlay.json',
      cleanup: mockCleanupLaunchSettings,
    });
  });

  it('calls spawn with claudeCli and includes --settings arg', async () => {
    const ctx = baseContext();
    await launchClaude(ctx);

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const [cmd, spawnArgs] = mockSpawn.mock.calls[0] as [string, string[]];
    expect(cmd).toBe('/usr/local/bin/claude');
    expect(spawnArgs).toContain('--settings');
  });

  it('inherits process env merged with provided env', async () => {
    const ctx = baseContext({ env: { CUSTOM_KEY: 'custom-value' } as NodeJS.ProcessEnv });
    await launchClaude(ctx);

    const spawnOpts = mockSpawn.mock.calls[0][2] as { env: NodeJS.ProcessEnv };
    expect(spawnOpts.env?.CUSTOM_KEY).toBe('custom-value');
  });

  it('passes stdio: inherit', async () => {
    await launchClaude(baseContext());
    const spawnOpts = mockSpawn.mock.calls[0][2] as { stdio: string };
    expect(spawnOpts.stdio).toBe('inherit');
  });

  it('appends image analysis args when imageAnalysisMcpReady=true', async () => {
    await launchClaude(baseContext({ imageAnalysisMcpReady: true }));
    const spawnArgs = mockSpawn.mock.calls[0][1] as string[];
    expect(spawnArgs).toContain('--mcp-image-analysis');
  });

  it('does not append image analysis args when imageAnalysisMcpReady=false', async () => {
    await launchClaude(baseContext({ imageAnalysisMcpReady: false }));
    const spawnArgs = mockSpawn.mock.calls[0][1] as string[];
    expect(spawnArgs).not.toContain('--mcp-image-analysis');
  });

  it('appends browser tool args when browserRuntimeEnv is set', async () => {
    await launchClaude(
      baseContext({ browserRuntimeEnv: { CCS_BROWSER: '1' } as NodeJS.ProcessEnv })
    );
    const spawnArgs = mockSpawn.mock.calls[0][1] as string[];
    expect(spawnArgs).toContain('--browser');
  });

  it('disallows native WebSearch without CCS steering when the launch snapshot is disabled', async () => {
    await launchClaude(
      baseContext({
        webSearchLaunch: {
          config: { enabled: false },
          enabled: false,
          native: false,
          hookEnv: { CCS_WEBSEARCH_ENABLED: '0', CCS_WEBSEARCH_SKIP: '1' },
        } as unknown as WebSearchLaunchState,
      })
    );
    const spawnArgs = mockSpawn.mock.calls[0][1] as string[];
    expect(spawnArgs).toContain('--disallowedTools');
    expect(spawnArgs).toContain('WebSearch');
    expect(spawnArgs).not.toContain('CCS WebSearch steering');
  });

  it('keeps native WebSearch when the launch snapshot is native', async () => {
    await launchClaude(
      baseContext({
        webSearchLaunch: {
          config: { enabled: false },
          enabled: false,
          native: true,
          hookEnv: { CCS_WEBSEARCH_ENABLED: '0', CCS_WEBSEARCH_SKIP: '1' },
        } as unknown as WebSearchLaunchState,
      })
    );
    const spawnArgs = mockSpawn.mock.calls[0][1] as string[];
    expect(spawnArgs).not.toContain('--disallowedTools');
    expect(spawnArgs).not.toContain('CCS WebSearch steering');
  });

  it('registers cleanup handlers after spawn', async () => {
    await launchClaude(baseContext());
    expect(mockSetupCleanupHandlers).toHaveBeenCalledTimes(1);
    // First arg should be the ChildProcess returned by spawn
    expect(mockSetupCleanupHandlers.mock.calls[0][0]).toBe(mockSpawnResult);
  });

  it('returns the ChildProcess from spawn', async () => {
    const result = await launchClaude(baseContext());
    expect(result).toBe(mockSpawnResult);
  });

  it('calls cleanup and rethrows when spawn throws synchronously', async () => {
    const spawnErr = new Error('ERR_INVALID_ARG_VALUE');
    mockSpawn.mockImplementationOnce(() => {
      throw spawnErr;
    });

    await expect(launchClaude(baseContext())).rejects.toThrow('ERR_INVALID_ARG_VALUE');
    expect(mockCleanupLaunchSettings).toHaveBeenCalledTimes(1);
  });

  describe('Windows shell escaping', () => {
    const originalPlatform = process.platform;

    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    });

    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    });

    it('uses shell mode for .cmd executables on Windows', async () => {
      await launchClaude(baseContext({ claudeCli: 'C:\\tools\\claude.cmd' }));
      const spawnOpts = mockSpawn.mock.calls[0][1] as { shell: string | boolean };
      // shell property should be set (cmd.exe from mock)
      expect(spawnOpts.shell).toBeTruthy();
    });

    it('skips shell mode for non-script executables on Windows', async () => {
      await launchClaude(baseContext({ claudeCli: 'C:\\tools\\claude.exe' }));
      // spawn should be called with separate args array, not a shell cmd string
      const [, secondArg] = mockSpawn.mock.calls[0];
      expect(Array.isArray(secondArg)).toBe(true);
    });
  });

  describe('ccs-notices mod on a TTY', () => {
    const originalIsTTY = process.stderr.isTTY;
    let tmpDir: string;
    let originalCcsHome: string | undefined;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-launcher-mods-test-'));
      originalCcsHome = process.env.CCS_HOME;
      process.env.CCS_HOME = tmpDir;
      Object.defineProperty(process.stderr, 'isTTY', { value: true, configurable: true });
    });

    afterEach(() => {
      endSessionNotices();
      Object.defineProperty(process.stderr, 'isTTY', {
        value: originalIsTTY,
        configurable: true,
      });
      if (originalCcsHome !== undefined) process.env.CCS_HOME = originalCcsHome;
      else delete process.env.CCS_HOME;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('passes --plugin-dir for ccs-notices before --settings', async () => {
      // A fake binary whose version is already cached, so no real `claude --version` runs.
      const claudeCli = path.join(tmpDir, 'claude');
      fs.writeFileSync(claudeCli, '#!/bin/sh\n');
      getCachedClaudeCliVersion(claudeCli, () => MIN_CLAUDE_MODS_VERSION);

      await launchClaude(baseContext({ claudeCli }));

      const spawnArgs = mockSpawn.mock.calls[0][1] as string[];
      const pluginDirIndex = spawnArgs.indexOf('--plugin-dir');
      expect(pluginDirIndex).toBeGreaterThanOrEqual(0);
      expect(pluginDirIndex).toBeLessThan(spawnArgs.indexOf('--settings'));
      expect(spawnArgs[pluginDirIndex + 1]).toBe(
        path.join(__dirname, '..', '..', '..', '..', 'claude-mods', SESSION_NOTICES_MOD)
      );

      const spawnOpts = mockSpawn.mock.calls[0][2] as { env: NodeJS.ProcessEnv };
      expect(spawnOpts.env?.[SESSION_NOTICES_ENV]).toBeTruthy();
    });
  });

  describe('ccs-pool mod on a TTY', () => {
    const originalIsTTY = process.stderr.isTTY;
    const modDir = (mod: string) =>
      path.join(__dirname, '..', '..', '..', '..', 'claude-mods', mod);
    const claudeAccount = (id: string, paused = false) => ({
      id,
      email: `${id}@example.test`,
      tokenFile: `claude-${id}.json`,
      isDefault: false,
      paused,
    });
    let tmpDir: string;
    let originalCcsHome: string | undefined;
    let claudeCli: string;
    let closedPort: number;

    /** A port nothing listens on, so the pool reader never reaches a real proxy. */
    async function findClosedPort(): Promise<number> {
      const server = net.createServer();
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as net.AddressInfo;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      return port;
    }

    function claudeContext(): ClaudeLaunchContext {
      return baseContext({ claudeCli, provider: 'claude', cfg: makeCfg({ port: closedPort }) });
    }

    function spawned(): { args: string[]; env: NodeJS.ProcessEnv } {
      const [, args, opts] = mockSpawn.mock.calls[0] as [
        string,
        string[],
        { env: NodeJS.ProcessEnv },
      ];
      return { args, env: opts.env };
    }

    function pluginDirs(args: string[]): string[] {
      return args.flatMap((arg, i) => (arg === '--plugin-dir' ? [args[i + 1]] : []));
    }

    beforeEach(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-launcher-pool-test-'));
      originalCcsHome = process.env.CCS_HOME;
      process.env.CCS_HOME = tmpDir;
      Object.defineProperty(process.stderr, 'isTTY', { value: true, configurable: true });
      claudeCli = path.join(tmpDir, 'claude');
      fs.writeFileSync(claudeCli, '#!/bin/sh\n');
      getCachedClaudeCliVersion(claudeCli, () => MIN_CLAUDE_MODS_VERSION);
      closedPort = await findClosedPort();
      (mockSpawnResult.on as ReturnType<typeof jest.fn>).mockClear();
      mockGetProviderAccounts.mockReset();
      mockGetProviderAccounts.mockReturnValue([claudeAccount('alice'), claudeAccount('bob')]);
    });

    afterEach(() => {
      endSessionPool();
      endSessionNotices();
      mockGetProviderAccounts.mockReset();
      mockGetProviderAccounts.mockReturnValue([]);
      Object.defineProperty(process.stderr, 'isTTY', {
        value: originalIsTTY,
        configurable: true,
      });
      if (originalCcsHome !== undefined) process.env.CCS_HOME = originalCcsHome;
      else delete process.env.CCS_HOME;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('exports the pool file and loads ccs-pool beside ccs-notices for a Claude pool', async () => {
      await launchClaude(claudeContext());

      const { args, env } = spawned();
      expect(pluginDirs(args)).toEqual([modDir(SESSION_NOTICES_MOD), modDir(SESSION_POOL_MOD)]);
      expect(args.indexOf('--plugin-dir')).toBeLessThan(args.indexOf('--settings'));
      const poolFile = env[SESSION_POOL_ENV];
      expect(poolFile).toBeTruthy();
      expect(path.dirname(poolFile as string)).toBe(
        path.join(getCcsDir(), 'cache', 'session-pool')
      );
      expect(env[SESSION_NOTICES_ENV]).toBeTruthy();
    });

    it('stops the pool reader when Claude exits or fails to start', async () => {
      await launchClaude(claudeContext());

      const on = (mockSpawnResult.on as ReturnType<typeof jest.fn>).mock.calls as Array<
        [string, unknown]
      >;
      expect(on).toContainEqual(['exit', endSessionPool]);
      expect(on).toContainEqual(['error', endSessionPool]);
    });

    it('removes the pool file when spawn throws', async () => {
      let poolFile: string | undefined;
      mockSpawn.mockImplementationOnce(
        (_cmd: string, _args: string[], opts: { env: NodeJS.ProcessEnv }) => {
          poolFile = opts.env[SESSION_POOL_ENV];
          throw new Error('ERR_INVALID_ARG_VALUE');
        }
      );

      await expect(launchClaude(claudeContext())).rejects.toThrow('ERR_INVALID_ARG_VALUE');
      expect(poolFile).toBeTruthy();
      // Let the first read, still in flight at the throw, settle: it must not recreate the file.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(fs.existsSync(poolFile as string)).toBe(false);
      expect(fs.existsSync(`${poolFile}.tmp`)).toBe(false);

      // The session was ended, so the next launch starts a new pool reader.
      mockSpawn.mockClear();
      await launchClaude(claudeContext());
      expect(spawned().env[SESSION_POOL_ENV]).toBeTruthy();
    });

    it('skips ccs-pool with fewer than two active Claude accounts', async () => {
      mockGetProviderAccounts.mockReturnValue([claudeAccount('alice'), claudeAccount('bob', true)]);
      await launchClaude(claudeContext());

      const { args, env } = spawned();
      expect(pluginDirs(args)).toEqual([modDir(SESSION_NOTICES_MOD)]);
      expect(env[SESSION_POOL_ENV]).toBeUndefined();
    });

    it('skips ccs-pool for providers other than Claude', async () => {
      await launchClaude(baseContext({ claudeCli, cfg: makeCfg({ port: closedPort }) }));

      const { args, env } = spawned();
      expect(pluginDirs(args)).toEqual([modDir(SESSION_NOTICES_MOD)]);
      expect(env[SESSION_POOL_ENV]).toBeUndefined();
      expect(mockGetProviderAccounts).not.toHaveBeenCalled();
    });
  });
});
