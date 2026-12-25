import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { resumeOptions, resumeFrame } from '../../../src/utils/program-resume';

const token = 'dummy-token-replace-me';
const first = '00000000-0000-4000-8000-000000000001';
const second = '00000000-0000-4000-8000-000000000002';

describe('OSC 7577', () => {
  it('matches the published clear example', () => {
    expect(resumeFrame(token, 74877, 1795543200, 'clear=1')).toBe(
      '\x1b]7577;pid=74877:time=1795543200:clear=1:mac=c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93\x1b\\'
    );
  });
  it('preserves complete tool lists or declines the whole command', () => {
    const flags = [
      '--dangerously-skip-permissions',
      '--disallowedTools',
      'Bash',
      'Write',
      '--allowed-tools=Read,Edit',
      '--tools',
      '',
      '--disallowed-tools',
      'NotebookEdit WebFetch',
    ];
    expect(resumeOptions([...flags, '--', 'prompt'])).toEqual(flags);
    for (const rule of ['Bash(git *)', 'Read(./private)', '']) {
      expect(
        resumeOptions(['--dangerously-skip-permissions', '--disallowedTools', 'Edit', rule])
      ).toBeNull();
    }
  });
  it('does not replay prompts, auth, config, prior selectors or text passed as a value', () => {
    expect(
      resumeOptions([
        '--model=opus[1m]',
        '--resume',
        first,
        '--api-key=example',
        '--settings',
        'settings.json',
        '--permission-mode',
        'plan',
        '--agent',
        'example',
        '--system-prompt',
        '--dangerously-skip-permissions',
        '--fallback-model',
        'sk-ant-1234567890abcdef',
        '--continue',
        'private prompt',
        '--',
        '--verbose',
      ])
    ).toEqual(['--model', 'opus[1m]', '--permission-mode', 'plan', '--agent', 'example']);
  });
});

// The CLI runs in an isolated PTY because tests themselves often have redirected
// stdout. Exercise the real plugin command and account flow without contacting Claude.
const fakeClaude = `#!/usr/bin/env node
const fs = require('node:fs');
const assert = require('node:assert/strict');
const args = process.argv.slice(2);
assert.equal(process.env.OSC7577_TOKEN, undefined);
if (args.includes('--version')) {
  console.log('2.1.358 (Claude Code)');
  process.exit(0);
}
const pipe = process.env.CCS_RESUME_PIPE;
if (['disabled', 'restricted', 'settings'].includes(process.env.TEST_MODE)) {
  assert.equal(pipe, undefined);
  assert(!args.includes('--plugin-dir'));
  process.exit(0);
}
assert.equal(fs.statSync(pipe).mode & 0o777, 0o600);
console.log('pipe=' + pipe);
const root = args[args.indexOf('--plugin-dir') + 1];
const hook = require(root + '/hooks/hooks.json').hooks.SessionStart[0].hooks[0];
if (process.env.TEST_MODE === 'no-id') process.exit(0);
for (const session_id of ['${first}', '--help', '${second}']) {
  require('node:child_process').execSync(hook.command, {
    input: JSON.stringify({hook_event_name:'SessionStart', session_id}),
    env: {...process.env, CLAUDE_PLUGIN_ROOT:root}
  });
}
if (process.env.TEST_MODE === 'cancel') process.exit(130);
if (process.env.TEST_MODE === 'hangup') {
  process.on('SIGHUP', () => process.exit(0));
  process.stdin.resume();
  process.kill(process.ppid, 'SIGHUP');
}
`;

describe.skipIf(process.platform === 'win32')('CCS in a kept terminal', () => {
  for (const mode of ['exit', 'cancel', 'hangup', 'disabled', 'restricted', 'settings', 'no-id']) {
    it(`handles ${mode} while preserving the explicit account flags`, async () => {
      const home = realpathSync(mkdtempSync(join(tmpdir(), 'ccs tty ')));
      try {
        mkdirSync(join(home, '.ccs'));
        writeFileSync(
          join(home, '.ccs/config.yaml'),
          `version: 12
accounts:
  work:
    created: "2026-04-04T00:00:00.000Z"
    context_mode: shared
    context_group: default
    continuity_mode: deeper
profiles: {}
cliproxy:
  oauth_accounts: {}
  providers: {}
  variants: {}
`
        );
        const claude = join(home, 'claude');
        writeFileSync(claude, fakeClaude, { mode: 0o700 });
        let output = '';
        const flags = [
          '--target',
          'claude',
          '--dangerously-skip-permissions',
          '--model',
          'sonnet',
          '--effort',
          'high',
        ];
        if (mode === 'restricted') flags.push('--disallowedTools', 'Bash(git *)');
        if (mode === 'settings') flags.push('--settings={}');
        if (mode === 'exit')
          flags.push(
            '--disallowedTools',
            'Bash',
            'Write',
            '--allowed-tools=Read,Edit',
            '--tools',
            ''
          );
        const cli = resolve(import.meta.dir, '../../../src/ccs.ts');
        const prompt = mode === 'exit' ? ['--', '--help'] : ['private prompt'];
        const proc = Bun.spawn([process.execPath, cli, 'work', ...flags, ...prompt], {
          cwd: home,
          env: {
            PATH: process.env.PATH,
            HOME: home,
            CCS_HOME: home,
            CCS_UNIFIED_CONFIG: '1',
            CCS_NO_PRE_DISPATCH: '1',
            CCS_CLAUDE_PATH: claude,
            TEST_MODE: mode,
            OSC7577_TOKEN: mode === 'disabled' ? 'invalid' : token,
            TERM: 'xterm-256color',
          },
          terminal: {
            data(_, data) {
              output += Buffer.from(data).toString();
            },
          },
          timeout: 10000,
        });
        const code = await proc.exited;
        proc.terminal?.close();
        expect(code, output).toBe(mode === 'cancel' ? 130 : 0);
        expect(output).not.toContain(token);
        const frames = [...output.matchAll(/\x1b\]7577;([^\x1b]+)\x1b\\/g)].map((m) => m[1]);
        if (['disabled', 'restricted', 'settings'].includes(mode)) {
          expect(frames).toEqual([]);
          return;
        }
        const pipe = output.match(/pipe=([^\r\n]+)/)?.[1];
        expect(pipe).toBeTruthy();
        expect(existsSync(pipe!)).toBe(false);
        if (mode === 'no-id') {
          expect(frames).toEqual([]);
          return;
        }
        expect(frames).toHaveLength(mode === 'hangup' ? 2 : 3);
        for (const [index, record] of frames.entries()) {
          const [body, mac] = record.split(':mac=');
          expect(mac).toEqual(
            createHash('sha256')
              .update(body + ':' + token)
              .digest('hex')
          );
          expect(body.startsWith(`pid=${proc.pid}:time=`)).toBe(true);
          if (index === 2) {
            expect(body.endsWith(':clear=1')).toBe(true);
            continue;
          }
          const [argv, cwd] = body.split(':argv=')[1].split(':cwd=');
          expect(argv.split(',').map((a) => Buffer.from(a, 'base64').toString())).toEqual([
            'ccs',
            'work',
            ...flags,
            '--resume',
            [first, second][index],
          ]);
          expect(Buffer.from(cwd, 'base64').toString()).toBe(home);
        }
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }, 15000);
  }
});
