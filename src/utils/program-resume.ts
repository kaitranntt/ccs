// Only CCS owns the terminal capability. Claude's hook supplies an ID, never a command.
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmdirSync, writeSync } from 'node:fs';
import { createServer } from 'node:net';
import { maskSecretTokens } from '../services/logging/log-redaction';
import type { ChildProcess } from 'node:child_process';
import { isClaudeSubcommandInvocation, claudeOptionTakesValue } from './claude-subcommand-detector';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const switches = new Set([
  '--dangerously-skip-permissions',
  '--allow-dangerously-skip-permissions',
  '--verbose',
  '--chrome',
  '--no-chrome',
  '--disable-slash-commands',
]);
const values = new Set(['--model', '--effort', '--permission-mode', '--agent', '--fallback-model']);

// Rebuild argv from approved persistent options. A prompt, bearer token, file,
// --settings blob, --continue or old --resume selector must never be replayed.
export function resumeOptions(args: readonly string[]): string[] {
  const saved: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') break;
    if (switches.has(arg)) {
      saved.push(arg);
      continue;
    }
    const [name, inline] = arg.split(/=(.*)/s);
    if (!values.has(name)) {
      if (inline === undefined && claudeOptionTakesValue(name)) i++;
      continue;
    }
    const value = inline ?? args[++i];
    if (
      value &&
      maskSecretTokens(value) === value &&
      /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,127}$/.test(value)
    ) {
      saved.push(name, value);
    }
  }
  return saved;
}

export function resumeFrame(token: string, pid: number, time: number, fields: string): string {
  const body = `pid=${pid}:time=${time}:${fields}`;
  const mac = createHash('sha256').update(body).update(':').update(token).digest('hex');
  return `\x1b]7577;${body}:mac=${mac}\x1b\\`;
}

function encode(value: string): string {
  return Buffer.from(value).toString('base64');
}

interface ResumeLaunch {
  token: string;
  plugin: string;
  prefix: string[];
}

// The CLI resolves exactly one target. Consume this once, at the actual
// interactive spawn, after profile routing and before any child is started.
let pending: ResumeLaunch | undefined;

export function configureProgramResume(
  token: string,
  plugin: string,
  profile: string,
  args: readonly string[]
): void {
  pending = undefined;
  if (
    maskSecretTokens(profile) !== profile ||
    !/^[A-Za-z0-9_-]{22,64}$/.test(token) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(profile)
  )
    return;
  if (
    isClaudeSubcommandInvocation(args) ||
    args.some((arg) =>
      [
        '-p',
        '--print',
        '--prompt',
        '--bare',
        '--no-session-persistence',
        '--help',
        '--version',
        '--remote',
        '--worktree',
        '-w',
      ].includes(arg.split('=')[0])
    )
  )
    return;
  pending = {
    token,
    plugin,
    prefix: [
      'ccs',
      ...(profile === 'default' ? [] : [profile]),
      ...resumeOptions(args),
      '--resume',
    ],
  };
}

export function prepareProgramResume(args: string[], env: NodeJS.ProcessEnv) {
  delete env.OSC7577_TOKEN;
  delete env.CCS_RESUME_PIPE;
  const launch = pending;
  pending = undefined;
  if (!launch) return;
  const { token, plugin, prefix } = launch;
  const cwd = process.cwd();
  if (/[\x00-\x1f\x7f-\x9f]/.test(cwd) || prefix.length + 1 > 64) return;

  // A private per-launch pipe avoids polling project history, including when
  // two CCS terminals use the same account and working directory.
  let directory: string | undefined;
  let pipe: string;
  let active: string | undefined;
  let terminating = false;
  const emit = (fields: string) => {
    const frame = resumeFrame(token, process.pid, Math.floor(Date.now() / 1000), fields);
    if (frame.length > 2048) return false;
    try {
      return writeSync(process.stderr.fd, frame) === frame.length;
    } catch {
      // The terminal may already be gone.
      return false;
    }
  };
  const report = (id: string) => {
    if (terminating || !UUID.test(id)) return;
    if (emit(`argv=${[...prefix, id].map(encode).join(',')}:cwd=${encode(cwd)}`)) active = id;
  };
  const server = createServer((socket) => {
    let id = '';
    socket.setTimeout(1000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('data', (chunk) => {
      id += chunk;
      if (id.length > 36) socket.destroy();
    });
    socket.on('end', () => report(id));
  });
  const close = () => {
    server.close(); // Node unlinks a listening Unix socket on close.
    if (directory) {
      try {
        rmdirSync(directory);
      } catch {
        /* best effort */
      }
    }
  };
  server.on('error', close);
  try {
    if (process.platform === 'win32') {
      pipe = String.raw`\\.\pipe\ccs-resume-` + randomBytes(16).toString('hex');
    } else {
      // Keep the path short enough for macOS and private even before chmod.
      directory = mkdtempSync('/tmp/ccs-resume-');
      pipe = directory + '/session.sock';
    }
    server.listen(pipe);
    if (directory) chmodSync(pipe, 0o600);
    server.unref();
  } catch {
    close();
    return;
  }
  args.unshift('--plugin-dir', plugin);
  env.CCS_RESUME_PIPE = pipe;

  const terminate = () => {
    terminating = true;
  };
  const hangup = () => {
    terminate();
    // The native launcher forwards HUP. Other launchers may instead rely
    // on the default disposition. Restore it when no forwarder is present.
    if (process.listenerCount('SIGHUP') === 0) {
      close();
      process.kill(process.pid, 'SIGHUP');
    }
  };
  const continued = () => {
    if (active) report(active);
  };
  const cleanup = (code?: number | null, signal?: NodeJS.Signals | null) => {
    process.off('SIGHUP', hangup);
    process.off('SIGTERM', terminate);
    process.off('SIGCONT', continued);
    process.off('exit', cleanup);
    close();
    const userExit = code === 0 || code === 130 || signal === 'SIGINT';
    if (active && !terminating && userExit && process.stderr.isTTY) emit('clear=1');
    terminating = true;
  };
  process.once('exit', cleanup);
  return (child: ChildProcess) => {
    process.once('SIGHUP', hangup);
    process.on('SIGTERM', terminate);
    process.on('SIGCONT', continued);
    child.once('exit', cleanup);
    child.once('error', () => cleanup());
  };
}
