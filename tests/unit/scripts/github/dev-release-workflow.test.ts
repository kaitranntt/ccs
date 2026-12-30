import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

function resolvePath(relativePath: string) {
  return path.resolve(import.meta.dir, relativePath);
}

function writeExecutable(filePath: string, content: string) {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
}

function buildSanitizedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) {
      sanitized[key] = value;
    }
  }
  return {
    ...sanitized,
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    ...extra,
  };
}

function setupDevReleaseHarness(options: { npmVersionsJson: string; advanceOriginDev?: boolean }) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-dev-release-test-'));
  const remoteDir = path.join(rootDir, 'remote.git');
  const workDir = path.join(rootDir, 'work');
  const binDir = path.join(rootDir, 'bin');
  const logFile = path.join(rootDir, 'calls.log');
  const outputFile = path.join(rootDir, 'github-output.txt');

  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(logFile, '');
  fs.writeFileSync(outputFile, '');

  const gitEnv = buildSanitizedEnv();

  execFileSync('git', ['init', '--bare', remoteDir], { env: gitEnv });
  execFileSync('git', ['clone', remoteDir, workDir], { env: gitEnv });
  execFileSync('git', ['-C', workDir, 'checkout', '-b', 'main'], { env: gitEnv });

  fs.writeFileSync(
    path.join(workDir, 'package.json'),
    JSON.stringify({ name: '@kaitranntt/ccs', version: '1.0.0' }, null, 2) + '\n'
  );
  execFileSync('git', ['-C', workDir, 'add', 'package.json'], { env: gitEnv });
  execFileSync('git', ['-C', workDir, 'commit', '-m', 'chore: init'], { env: gitEnv });
  execFileSync('git', ['-C', workDir, 'tag', 'v1.0.0'], { env: gitEnv });
  execFileSync('git', ['-C', workDir, 'push', '-u', 'origin', 'main', '--tags'], { env: gitEnv });

  execFileSync('git', ['-C', workDir, 'checkout', '-b', 'dev'], { env: gitEnv });
  fs.writeFileSync(path.join(workDir, 'feature.txt'), 'dev-1\n');
  execFileSync('git', ['-C', workDir, 'add', 'feature.txt'], { env: gitEnv });
  execFileSync('git', ['-C', workDir, 'commit', '-m', 'feat: first'], { env: gitEnv });
  execFileSync('git', ['-C', workDir, 'tag', 'v1.0.0-dev.1'], { env: gitEnv });
  fs.writeFileSync(path.join(workDir, 'feature.txt'), 'dev-2\n');
  execFileSync('git', ['-C', workDir, 'add', 'feature.txt'], { env: gitEnv });
  execFileSync('git', ['-C', workDir, 'commit', '-m', 'feat: second'], { env: gitEnv });
  execFileSync('git', ['-C', workDir, 'push', '-u', 'origin', 'dev', '--tags'], { env: gitEnv });

  if (options.advanceOriginDev) {
    const otherDir = path.join(rootDir, 'other');
    execFileSync('git', ['clone', '--branch', 'dev', remoteDir, otherDir], { env: gitEnv });
    fs.writeFileSync(path.join(otherDir, 'feature.txt'), 'dev-3\n');
    execFileSync('git', ['-C', otherDir, 'add', 'feature.txt'], { env: gitEnv });
    execFileSync('git', ['-C', otherDir, 'commit', '-m', 'feat: newer'], { env: gitEnv });
    execFileSync('git', ['-C', otherDir, 'push', 'origin', 'dev'], { env: gitEnv });
  }

  writeExecutable(
    path.join(binDir, 'npm'),
    `#!/bin/bash
set -euo pipefail
echo "npm:$*" >> "${logFile}"
case "\${1:-}" in
  view)
    if [[ "\${2:-}" == *@* ]] && [[ "\${3:-}" == "version" ]]; then
      ver="\${2##*@}"
      if printf '%s' '${options.npmVersionsJson}' | jq -e --arg v "$ver" 'index($v) != null' >/dev/null 2>&1; then
        echo "$ver"
        exit 0
      fi
      exit 1
    fi
    if [[ "\${3:-}" == "versions" ]]; then
      printf '%s\\n' '${options.npmVersionsJson}'
      exit 0
    fi
    exit 1
    ;;
  version)
    ver="$2"
    tmp=$(mktemp)
    jq --arg v "$ver" '.version = $v' package.json > "$tmp"
    mv "$tmp" package.json
    ;;
  publish)
    echo "origin-dev-at-publish:$(git ls-remote origin refs/heads/dev | awk '{print $1}')" >> "${logFile}"
    echo "head-at-publish:$(git rev-parse HEAD)" >> "${logFile}"
    ;;
esac
`
  );

  writeExecutable(
    path.join(binDir, 'gh'),
    `#!/bin/bash
set -euo pipefail
echo "gh:$*" >> "${logFile}"
if [[ "\${1:-}" == "release" ]] && [[ "\${2:-}" == "view" ]]; then
  exit 1
fi
`
  );

  return { rootDir, remoteDir, workDir, binDir, logFile, outputFile };
}

describe('dev release workflow', () => {
  test('uses PAT_TOKEN for protected dev branch release pushes', () => {
    const workflowPath = resolvePath('../../../../.github/workflows/dev-release.yml');

    expect(fs.existsSync(workflowPath)).toBe(true);

    const workflow = fs.readFileSync(workflowPath, 'utf8');
    const checkoutSection = workflow.slice(
      workflow.indexOf('- name: Checkout'),
      workflow.indexOf('- name: Setup Bun')
    );
    const releaseSection = workflow.slice(
      workflow.indexOf('- name: Release'),
      workflow.indexOf('- name: Notify Discord')
    );

    expect(workflow).toContain('name: Dev Release');
    expect(workflow).toContain('branches: [dev]');
    expect(workflow.match(/runs-on: ubuntu-latest/g)).toHaveLength(2);
    expect(checkoutSection).toContain('persist-credentials: false');
    expect(checkoutSection).not.toContain('token: ${{ secrets.PAT_TOKEN }}');
    expect(checkoutSection).not.toContain('token: ${{ github.token }}');
    expect(releaseSection).toContain('echo "::add-mask::${auth_header}"');
    expect(releaseSection).toContain('GIT_CONFIG_COUNT=2');
    expect(releaseSection).toContain('GIT_CONFIG_KEY_0=http.https://github.com/kaitranntt/ccs.extraheader');
    expect(releaseSection).toContain('GIT_CONFIG_VALUE_0="AUTHORIZATION: basic ${auth_header}"');
    expect(releaseSection).toContain('GIT_CONFIG_KEY_1=http.https://github.com/kaitranntt/ccs.git.extraheader');
    expect(releaseSection).toContain('GIT_CONFIG_VALUE_1="AUTHORIZATION: basic ${auth_header}"');
    expect(releaseSection).toContain('GITHUB_TOKEN: ${{ secrets.PAT_TOKEN }}');
    expect(releaseSection).toContain('GH_TOKEN: ${{ secrets.PAT_TOKEN }}');
    expect(releaseSection).not.toContain('GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}');
    expect(releaseSection).not.toContain('GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}');
    expect(workflow).toContain('id-token: write');
    expect(workflow).toContain('npm install -g npm@^11.5.1');
    expect(workflow).not.toContain('NPM_TOKEN');
    expect(workflow).not.toContain('NODE_AUTH_TOKEN');
  });

  test('keeps release commits visible to promotion PR CI', () => {
    const workflowPath = resolvePath('../../../../.github/workflows/dev-release.yml');
    const scriptPath = resolvePath('../../../../scripts/dev-release.sh');

    const workflow = fs.readFileSync(workflowPath, 'utf8');
    const script = fs.readFileSync(scriptPath, 'utf8');

    expect(workflow).toContain('should_release: ${{ steps.release-guard.outputs.should_release }}');
    expect(workflow).toContain('"chore(release): "*)');
    expect(workflow).toContain("needs.guard.outputs.should_release == 'true'");
    expect(workflow).not.toContain('github.event.head_commit.message');
    expect(workflow).not.toContain('!startsWith(');
    expect(workflow).not.toContain("contains(github.event.head_commit.message, '[skip ci]')");
    expect(script).toContain('LEGACY_CURRENT_RELEASE_SUBJECT="${CURRENT_RELEASE_SUBJECT} [skip ci]"');
    expect(script).toContain('[[ "$HEAD_SUBJECT" == "$CURRENT_RELEASE_SUBJECT" ]]');
    expect(script).toContain('[[ "$HEAD_SUBJECT" == "$LEGACY_CURRENT_RELEASE_SUBJECT" ]]');
    expect(script).toContain('git commit -m "chore(release): ${VERSION}"');
    expect(script).not.toContain('git commit -m "chore(release): ${VERSION} [skip ci]"');
  });

  test('publishes dev releases with explicit public access for scoped package', () => {
    const packageJsonPath = resolvePath('../../../../package.json');
    const scriptPath = resolvePath('../../../../scripts/dev-release.sh');

    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    const script = fs.readFileSync(scriptPath, 'utf8');

    expect(packageJson.name).toBe('@kaitranntt/ccs');
    expect(packageJson.publishConfig).toEqual({ access: 'public' });
    expect(script).toContain('npm publish --tag dev --access public');
  });

  test('skips untagged npm dev versions and pushes dev branch before npm publish', () => {
    const scriptPath = resolvePath('../../../../scripts/dev-release.sh');
    const harness = setupDevReleaseHarness({
      npmVersionsJson: JSON.stringify(['1.0.0', '1.0.0-dev.1', '1.0.0-dev.2']),
    });

    try {
      execFileSync('bash', [scriptPath], {
        cwd: harness.workDir,
        env: buildSanitizedEnv({
          NO_COLOR: '1',
          PATH: `${harness.binDir}:${process.env.PATH ?? ''}`,
          GITHUB_OUTPUT: harness.outputFile,
        }),
        stdio: 'pipe',
      });

      const log = fs.readFileSync(harness.logFile, 'utf8');
      const output = fs.readFileSync(harness.outputFile, 'utf8');
      const pkg = JSON.parse(fs.readFileSync(path.join(harness.workDir, 'package.json'), 'utf8'));

      expect(pkg.version).toBe('1.0.0-dev.3');
      expect(output).toContain('version=1.0.0-dev.3');
      expect(output).toContain('released=true');
      expect(log).toContain('npm:publish --tag dev --access public');

      const originMatch = log.match(/^origin-dev-at-publish:([0-9a-f]+)$/m);
      const headMatch = log.match(/^head-at-publish:([0-9a-f]+)$/m);
      expect(originMatch?.[1]).toBeTruthy();
      expect(originMatch?.[1]).toBe(headMatch?.[1]);

      const remoteTags = execFileSync('git', ['-C', harness.remoteDir, 'tag', '-l'], {
        env: buildSanitizedEnv(),
        encoding: 'utf8',
      });
      expect(remoteTags).toContain('v1.0.0-dev.3');
    } finally {
      fs.rmSync(harness.rootDir, { recursive: true, force: true });
    }
  });

  test('skips cleanly without publishing when origin/dev advances ahead of HEAD', () => {
    const scriptPath = resolvePath('../../../../scripts/dev-release.sh');
    const harness = setupDevReleaseHarness({
      npmVersionsJson: JSON.stringify(['1.0.0', '1.0.0-dev.1']),
      advanceOriginDev: true,
    });

    try {
      execFileSync('bash', [scriptPath], {
        cwd: harness.workDir,
        env: buildSanitizedEnv({
          NO_COLOR: '1',
          PATH: `${harness.binDir}:${process.env.PATH ?? ''}`,
          GITHUB_OUTPUT: harness.outputFile,
        }),
        stdio: 'pipe',
      });

      const log = fs.readFileSync(harness.logFile, 'utf8');
      const output = fs.readFileSync(harness.outputFile, 'utf8');

      expect(output).toContain('released=false');
      expect(log).not.toContain('npm:publish');
    } finally {
      fs.rmSync(harness.rootDir, { recursive: true, force: true });
    }
  });

  test('fails loudly without publishing when git push fails and origin/dev did not advance', () => {
    const scriptPath = resolvePath('../../../../scripts/dev-release.sh');
    const harness = setupDevReleaseHarness({
      npmVersionsJson: JSON.stringify(['1.0.0', '1.0.0-dev.1']),
    });

    try {
      writeExecutable(
        path.join(harness.remoteDir, 'hooks', 'pre-receive'),
        '#!/bin/bash\necho "protected branch rejection" >&2\nexit 1\n'
      );

      let exitStatus = 0;
      try {
        execFileSync('bash', [scriptPath], {
          cwd: harness.workDir,
          env: buildSanitizedEnv({
            NO_COLOR: '1',
            PATH: `${harness.binDir}:${process.env.PATH ?? ''}`,
            GITHUB_OUTPUT: harness.outputFile,
          }),
          stdio: 'pipe',
        });
      } catch (err) {
        exitStatus = (err as { status?: number }).status ?? 1;
      }

      const log = fs.readFileSync(harness.logFile, 'utf8');
      expect(exitStatus).not.toBe(0);
      expect(log).not.toContain('npm:publish');
    } finally {
      fs.rmSync(harness.rootDir, { recursive: true, force: true });
    }
  });

  test('defers cleanly without publishing when origin/dev advances right before git push', () => {
    const scriptPath = resolvePath('../../../../scripts/dev-release.sh');
    const harness = setupDevReleaseHarness({
      npmVersionsJson: JSON.stringify(['1.0.0', '1.0.0-dev.1']),
    });

    try {
      const sanitizedEnv = buildSanitizedEnv();
      const otherDir = path.join(harness.rootDir, 'racer');
      const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      execFileSync(realGit, ['clone', '--branch', 'dev', harness.remoteDir, otherDir], {
        env: sanitizedEnv,
      });
      fs.writeFileSync(path.join(otherDir, 'feature.txt'), 'racer\n');
      execFileSync(realGit, ['-C', otherDir, 'add', 'feature.txt'], { env: sanitizedEnv });
      execFileSync(
        realGit,
        [
          '-C',
          otherDir,
          '-c',
          'user.name=Racer',
          '-c',
          'user.email=racer@example.com',
          'commit',
          '-m',
          'feat: concurrent merge',
        ],
        { env: sanitizedEnv }
      );

      // Git wrapper pushes racer commit right before dev-release.sh executes `git push origin HEAD:dev`
      const racerPushedMarker = path.join(harness.rootDir, 'racer-pushed');
      writeExecutable(
        path.join(harness.binDir, 'git'),
        `#!/bin/bash
set -euo pipefail
if [[ "\${1:-}" == "push" ]] && [[ "\${2:-}" == "origin" ]] && [[ "\${3:-}" == "HEAD:dev" ]] && [[ ! -f "${racerPushedMarker}" ]]; then
  touch "${racerPushedMarker}"
  "${realGit}" -C "${otherDir}" push origin dev >/dev/null 2>&1
fi
exec "${realGit}" "$@"
`
      );

      execFileSync('bash', [scriptPath], {
        cwd: harness.workDir,
        env: buildSanitizedEnv({
          NO_COLOR: '1',
          PATH: `${harness.binDir}:${process.env.PATH ?? ''}`,
          GITHUB_OUTPUT: harness.outputFile,
        }),
        stdio: 'pipe',
      });

      const log = fs.readFileSync(harness.logFile, 'utf8');
      const output = fs.readFileSync(harness.outputFile, 'utf8');
      expect(output).toContain('released=false');
      expect(log).not.toContain('npm:publish');
    } finally {
      fs.rmSync(harness.rootDir, { recursive: true, force: true });
    }
  });
});
