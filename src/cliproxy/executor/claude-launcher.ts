/**
 * Claude Launcher — Concern H
 *
 * Handles final argument assembly, trace context injection, Windows shell
 * escaping, spawning the Claude CLI process, starting the runtime quota
 * monitor, and wiring up cleanup handlers.
 */

import { prepareProgramResume } from '../../utils/program-resume';
import { spawn, ChildProcess } from 'child_process';
import * as os from 'os';
import { escapeShellArg, getWindowsEscapedCommandShell } from '../../utils/shell-executor';
import { getProviderSettingsPath } from '../config/config-generator';
import {
  ensureWebSearchMcpOrThrow as _ensureWebSearchMcpOrThrow,
  appendThirdPartyWebSearchToolArgs,
  createWebSearchTraceContext,
} from '../../utils/websearch-manager';
import type { WebSearchLaunchState } from '../../utils/websearch-manager';
import { appendThirdPartyImageAnalysisToolArgs } from '../../utils/image-analysis/claude-tool-args';
import { appendBrowserToolArgs } from '../../utils/browser';
import { getDefaultAccount } from '../accounts/account-manager';
import { CLIProxyProvider, ExecutorConfig } from '../types';
import { CodexReasoningProxy } from '../ai-providers/codex-reasoning-proxy';
import { ToolSanitizationProxy } from '../proxy/tool-sanitization-proxy';
import { HttpsTunnelProxy } from '../proxy/https-tunnel-proxy';
import { setupCleanupHandlers } from './session-bridge';
import {
  SESSION_NOTICES_ENV,
  beginSessionNotices,
  endSessionNotices,
} from '../accounts/session-notices';
import { SESSION_POOL_ENV, beginSessionPool, endSessionPool } from '../accounts/session-pool';
import { SESSION_NOTICES_MOD, SESSION_POOL_MOD, buildBundledModArgs } from './claude-mods';
import { prepareLaunchSettings } from './launch-settings';
import { resolveRuntimeQuotaMonitorProviders } from './account-resolution';
import {
  isClaudeSubcommandInvocation,
  stripClaudeCodeFeatureBlockingEnv,
  stripClaudeSubcommandSessionArgs,
  stripSubcommandBlockingEnv,
} from '../../utils/claude-subcommand-detector';

export interface ClaudeLaunchContext {
  /** Path to the Claude CLI executable */
  claudeCli: string;
  /** Pre-filtered Claude args (CCS flags already stripped) */
  claudeArgs: string[];
  /** Fully assembled environment variables (without trace additions) */
  env: NodeJS.ProcessEnv;
  /** Resolved executor config */
  cfg: ExecutorConfig;
  /** Active CLIProxy provider */
  provider: CLIProxyProvider;
  /** Providers derived from composite tiers (empty for simple providers) */
  compositeProviders: CLIProxyProvider[];
  /** Whether local OAuth was skipped (remote proxy auth in use) */
  skipLocalAuth: boolean;
  /** Session ID for cleanup tracking */
  sessionId: string | undefined;
  /** Whether image analysis MCP is ready */
  imageAnalysisMcpReady: boolean;
  /** WebSearch state captured when launch provisioning ran */
  webSearchLaunch: WebSearchLaunchState;
  /** Browser runtime environment variables (undefined if browser not active) */
  browserRuntimeEnv: NodeJS.ProcessEnv | undefined;
  /** Inherited Claude config dir for continuity */
  inheritedClaudeConfigDir: string | undefined;
  /** Active Codex reasoning proxy (if any) */
  codexReasoningProxy: CodexReasoningProxy | null;
  /** Active tool sanitization proxy (if any) */
  toolSanitizationProxy: ToolSanitizationProxy | null;
  /** Active HTTPS tunnel proxy (if any) */
  httpsTunnel: HttpsTunnelProxy | null;
  /** Whether verbose logging is enabled */
  verbose: boolean;
}

/**
 * Assemble final Claude CLI arguments, inject trace context, spawn the process,
 * start the runtime quota monitor, and wire cleanup handlers.
 *
 * @returns The spawned ChildProcess for the Claude CLI.
 */
export async function launchClaude(context: ClaudeLaunchContext): Promise<ChildProcess> {
  const {
    claudeCli,
    claudeArgs,
    env,
    cfg,
    provider,
    compositeProviders,
    skipLocalAuth,
    sessionId,
    imageAnalysisMcpReady,
    webSearchLaunch,
    browserRuntimeEnv,
    inheritedClaudeConfigDir,
    codexReasoningProxy,
    toolSanitizationProxy,
    httpsTunnel,
    verbose,
  } = context;

  const isWindows = process.platform === 'win32';
  const needsShell = isWindows && /\.(cmd|bat|ps1)$/i.test(claudeCli);

  const persistedSettingsPath = cfg.customSettingsPath
    ? cfg.customSettingsPath.replace(/^~/, os.homedir())
    : getProviderSettingsPath(provider);

  // Claude subcommands (agents, doctor, mcp, ...) don't accept `--settings` —
  // its presence flips `agents` into list mode instead of opening the
  // interactive agent view. Provider routing still flows via env vars.
  // Issue #1218.
  const isSubcommand = isClaudeSubcommandInvocation(claudeArgs);
  const claudeSessionArgs = isSubcommand
    ? stripClaudeSubcommandSessionArgs(claudeArgs)
    : claudeArgs;

  // The persisted settings file pins ANTHROPIC_BASE_URL straight at CLIProxy.
  // Claude applies the settings `env` block over the inherited environment, so
  // without this overlay it would override the ephemeral proxy-chain URL CCS
  // injected via env and bypass the tool-sanitization / codex-reasoning proxies
  // (surfacing as `400 {"detail":"System messages are not allowed"}` for Codex).
  // Subcommands skip `--settings`, so they keep the persisted path untouched.
  const { settingsPath, cleanup: cleanupLaunchSettings } = isSubcommand
    ? { settingsPath: persistedSettingsPath, cleanup: () => {} }
    : prepareLaunchSettings(persistedSettingsPath, env);

  // Assemble final args: image analysis tools → browser tools → web search tools → settings
  const imageAnalysisArgs = imageAnalysisMcpReady
    ? appendThirdPartyImageAnalysisToolArgs(claudeSessionArgs)
    : claudeSessionArgs;
  const browserArgs = browserRuntimeEnv
    ? appendBrowserToolArgs(imageAnalysisArgs)
    : imageAnalysisArgs;
  const launchArgs = isSubcommand
    ? appendThirdPartyWebSearchToolArgs(
        browserArgs,
        webSearchLaunch.enabled,
        webSearchLaunch.native
      )
    : [
        '--settings',
        settingsPath,
        ...appendThirdPartyWebSearchToolArgs(
          browserArgs,
          webSearchLaunch.enabled,
          webSearchLaunch.native
        ),
      ];

  // Inject web search trace context into env
  const traceEnv = createWebSearchTraceContext({
    launcher: 'cliproxy.executor',
    args: launchArgs,
    profile: cfg.profileName || provider,
    profileType: 'cliproxy',
    settingsPath,
    claudeConfigDir: inheritedClaudeConfigDir,
  });
  const baseTracedEnv = stripClaudeCodeFeatureBlockingEnv({ ...env, ...traceEnv });
  // Strip telemetry-disable env vars for subcommands; otherwise Claude's
  // `agents`/`mcp`/... TUIs silently fall back to non-interactive list mode.
  // Issue #1218.
  const strippedEnv = isSubcommand ? stripSubcommandBlockingEnv(baseTracedEnv) : baseTracedEnv;

  // Claude's TUI owns the terminal while it runs: route CCS alerts (quota low /
  // exhausted) to a notices file the session can read, and print them on exit.
  const noticesFile = !isSubcommand && process.stderr.isTTY ? beginSessionNotices() : null;
  // A Claude pool of two or more accounts also gets its live usage (5h / weekly
  // per account), read from the proxy by this process; the secret stays here.
  const poolFile =
    noticesFile && provider === 'claude' ? beginSessionPool({ port: cfg.port }) : null;
  const tracedEnv = noticesFile
    ? {
        ...strippedEnv,
        [SESSION_NOTICES_ENV]: noticesFile,
        ...(poolFile ? { [SESSION_POOL_ENV]: poolFile } : {}),
      }
    : strippedEnv;
  // The bundled ccs-notices mod shows those alerts in-app (toast + status line);
  // ccs-pool draws the pool's usage in a row above the prompt.
  const sessionArgs = noticesFile
    ? [
        ...buildBundledModArgs(claudeCli, [
          SESSION_NOTICES_MOD,
          ...(poolFile ? [SESSION_POOL_MOD] : []),
        ]),
        ...launchArgs,
      ]
    : launchArgs;

  // Spawn: Windows .cmd/.bat/.ps1 need shell escaping; all others spawn directly
  const attachResume = prepareProgramResume(sessionArgs, tracedEnv);
  let claude: ChildProcess;
  try {
    if (needsShell) {
      const cmdString = [claudeCli, ...sessionArgs].map(escapeShellArg).join(' ');
      claude = spawn(cmdString, {
        stdio: 'inherit',
        windowsHide: true,
        shell: getWindowsEscapedCommandShell(),
        env: tracedEnv,
      });
    } else {
      claude = spawn(claudeCli, sessionArgs, {
        stdio: 'inherit',
        windowsHide: true,
        env: tracedEnv,
      });
    }
  } catch (spawnError) {
    // spawn() can throw synchronously (e.g. invalid arg/env). Remove the
    // runtime settings overlay before propagating so the secret-bearing temp
    // file is not orphaned. cleanup is idempotent.
    cleanupLaunchSettings();
    if (noticesFile) endSessionNotices();
    if (poolFile) endSessionPool();
    throw spawnError;
  }

  attachResume?.(claude);
  // Registered before setupCleanupHandlers' exit handler (which exits the
  // process), so held-back notices print once the TUI has released the terminal.
  if (noticesFile) {
    claude.on('exit', endSessionNotices);
    claude.on('error', endSessionNotices);
  }
  if (poolFile) {
    claude.on('exit', endSessionPool);
    claude.on('error', endSessionPool);
  }

  // Remove the runtime settings overlay once Claude has read it and exited.
  // cleanup is idempotent, so registering on both events is safe.
  claude.on('exit', cleanupLaunchSettings);
  claude.on('error', cleanupLaunchSettings);

  // Start runtime quota monitor (adaptive polling during session)
  if (!skipLocalAuth) {
    const { startQuotaMonitor } = await import('../quota/quota-manager');
    for (const monitorProvider of resolveRuntimeQuotaMonitorProviders(
      provider,
      compositeProviders
    )) {
      const monitorAccount = getDefaultAccount(monitorProvider);
      if (monitorAccount) {
        startQuotaMonitor(monitorProvider, monitorAccount.id);
      }
    }
  }

  // Wire cleanup handlers (process exit, SIGINT, SIGTERM, proxy teardown)
  setupCleanupHandlers(
    claude,
    sessionId,
    cfg.port,
    codexReasoningProxy,
    toolSanitizationProxy,
    httpsTunnel,
    verbose
  );

  return claude;
}
