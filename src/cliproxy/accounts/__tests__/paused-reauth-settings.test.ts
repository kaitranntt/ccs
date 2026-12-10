import { describe, expect, it } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runWithScopedCcsHome } from '../../../utils/config-manager';
import {
  getProviderAccounts,
  loadAccountsRegistry,
  pauseAccount,
  registerAccount,
  resumeAccount,
} from '../account-manager';
import { mergeExistingTokenMetadata } from '../paused-token-metadata';
import { registerAccountFromToken } from '../../auth/token-manager';

async function withIsolatedHome<T>(fn: (homeDir: string) => Promise<T> | T): Promise<T> {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-paused-reauth-'));
  try {
    return await runWithScopedCcsHome(homeDir, () => fn(homeDir));
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
}

describe('paused account re-authentication preserves token settings and paused state', () => {
  it('keeps paused state and merges prefix, priority, headers, and proxy_url on registerAccount', async () => {
    await withIsolatedHome((homeDir) => {
      const cliproxyDir = path.join(homeDir, '.ccs', 'cliproxy');
      const authDir = path.join(cliproxyDir, 'auth');
      const pausedDir = path.join(cliproxyDir, 'auth-paused');
      const tokenFile = 'claude-team@example.com.json';
      const activePath = path.join(authDir, tokenFile);
      const pausedPath = path.join(pausedDir, tokenFile);

      fs.mkdirSync(authDir, { recursive: true });
      fs.writeFileSync(
        activePath,
        JSON.stringify({
          type: 'claude',
          email: 'team@example.com',
          access_token: 'old-access',
          refresh_token: 'old-refresh',
          expired: '2026-01-01T00:00:00.000Z',
          prefix: 'team',
          priority: 2,
          headers: { 'X-Team-Pool': 'alpha' },
          proxy_url: 'http://127.0.0.1:8888',
          disabled: false,
        }),
        'utf8'
      );

      registerAccount('claude', tokenFile, 'team@example.com', 'team-work');
      expect(pauseAccount('claude', 'team@example.com')).toBe(true);
      expect(fs.existsSync(activePath)).toBe(false);
      expect(fs.existsSync(pausedPath)).toBe(true);

      const pausedBefore = getProviderAccounts('claude').find(
        (account) => account.id === 'team@example.com'
      );
      expect(pausedBefore?.paused).toBe(true);
      expect(pausedBefore?.pausedAt).toBeDefined();

      // Simulate CLIProxyAPI writing a bare token to auth/ upon re-authentication
      fs.writeFileSync(
        activePath,
        JSON.stringify({
          type: 'claude',
          email: 'team@example.com',
          access_token: 'fresh-access',
          refresh_token: 'fresh-refresh',
          expired: '2099-01-01T00:00:00.000Z',
          last_refresh: '2026-12-10T00:00:00.000Z',
        }),
        'utf8'
      );

      const reauthed = registerAccount('claude', tokenFile, 'team@example.com');
      expect(reauthed.paused).toBe(true);
      expect(reauthed.pausedAt).toBe(pausedBefore?.pausedAt);
      expect(reauthed.nickname).toBe('team-work');

      // Token must be moved back to auth-paused/, not left active in auth/
      expect(fs.existsSync(activePath)).toBe(false);
      expect(fs.existsSync(pausedPath)).toBe(true);

      const mergedToken = JSON.parse(fs.readFileSync(pausedPath, 'utf8')) as Record<
        string,
        unknown
      >;
      expect(mergedToken.access_token).toBe('fresh-access');
      expect(mergedToken.refresh_token).toBe('fresh-refresh');
      expect(mergedToken.expired).toBe('2099-01-01T00:00:00.000Z');
      expect(mergedToken.last_refresh).toBe('2026-12-10T00:00:00.000Z');
      expect(mergedToken.prefix).toBe('team');
      expect(mergedToken.priority).toBe(2);
      expect(mergedToken.headers).toEqual({ 'X-Team-Pool': 'alpha' });
      expect(mergedToken.proxy_url).toBe('http://127.0.0.1:8888');
      expect(mergedToken.disabled).toBe(false);

      // Registry stays paused across reads and resume/pause round-trip keeps settings
      const registry = loadAccountsRegistry();
      expect(registry.providers.claude?.accounts['team@example.com']?.paused).toBe(true);
      expect(registry.providers.claude?.accounts['team@example.com']?.pausedAt).toBe(
        pausedBefore?.pausedAt
      );

      expect(resumeAccount('claude', 'team@example.com')).toBe(true);
      expect(fs.existsSync(activePath)).toBe(true);
      const resumedToken = JSON.parse(fs.readFileSync(activePath, 'utf8')) as Record<
        string,
        unknown
      >;
      expect(resumedToken.prefix).toBe('team');
      expect(resumedToken.priority).toBe(2);
      expect(resumedToken.access_token).toBe('fresh-access');

      expect(pauseAccount('claude', 'team@example.com')).toBe(true);
      expect(fs.existsSync(pausedPath)).toBe(true);
      const repausedToken = JSON.parse(fs.readFileSync(pausedPath, 'utf8')) as Record<
        string,
        unknown
      >;
      expect(repausedToken.prefix).toBe('team');
      expect(repausedToken.priority).toBe(2);
    });
  });

  it('preserves paused #variant account settings without disturbing an active same-email sibling', async () => {
    await withIsolatedHome((homeDir) => {
      const cliproxyDir = path.join(homeDir, '.ccs', 'cliproxy');
      const authDir = path.join(cliproxyDir, 'auth');
      const pausedDir = path.join(cliproxyDir, 'auth-paused');
      const personalFile = 'claude-1111aaaa-user@example.com.json';
      const teamFile = 'claude-2222bbbb-user@example.com.json';

      fs.mkdirSync(authDir, { recursive: true });
      fs.writeFileSync(
        path.join(authDir, personalFile),
        JSON.stringify({
          type: 'claude',
          email: 'user@example.com',
          access_token: 'personal-access',
          prefix: 'personal',
        }),
        'utf8'
      );
      fs.writeFileSync(
        path.join(authDir, teamFile),
        JSON.stringify({
          type: 'claude',
          email: 'user@example.com',
          access_token: 'team-old-access',
          prefix: 'team',
          priority: 3,
        }),
        'utf8'
      );

      registerAccount('claude', personalFile, 'user@example.com', 'personal');
      registerAccount('claude', teamFile, 'user@example.com', 'team');

      expect(pauseAccount('claude', 'user@example.com#2222bbbb')).toBe(true);

      // Re-auth writes a fresh bare token for the paused #2222bbbb variant
      fs.writeFileSync(
        path.join(authDir, teamFile),
        JSON.stringify({
          type: 'claude',
          email: 'user@example.com',
          access_token: 'team-new-access',
          refresh_token: 'team-new-refresh',
        }),
        'utf8'
      );

      const registered = registerAccountFromToken(
        'claude',
        authDir,
        undefined,
        false,
        'user@example.com#2222bbbb'
      );

      expect(registered?.id).toBe('user@example.com#2222bbbb');
      expect(registered?.paused).toBe(true);
      expect(fs.existsSync(path.join(authDir, teamFile))).toBe(false);
      expect(fs.existsSync(path.join(authDir, personalFile))).toBe(true);

      const pausedTeamToken = JSON.parse(
        fs.readFileSync(path.join(pausedDir, teamFile), 'utf8')
      ) as Record<string, unknown>;
      expect(pausedTeamToken.access_token).toBe('team-new-access');
      expect(pausedTeamToken.prefix).toBe('team');
      expect(pausedTeamToken.priority).toBe(3);

      const accounts = getProviderAccounts('claude');
      expect(accounts.find((a) => a.id === 'user@example.com#1111aaaa')?.paused).toBeFalsy();
      expect(accounts.find((a) => a.id === 'user@example.com#2222bbbb')?.paused).toBe(true);
    });
  });

  it('skips OAuth token payload and provider-specific grant/credential keys during metadata merge', () => {
    const mergedAgy = mergeExistingTokenMetadata(
      'agy',
      {
        access_token: 'old-access',
        refresh_token: 'old-refresh',
        id_token: 'old-id',
        expired: 'old-expired',
        last_refresh: 'old-refresh-at',
        expires_in: 120,
        scope: 'old-scope',
        aicode_scope_granted: true,
        antigravity_capability_hints: { tier: 'pro' },
        portal: 'legacy-portal',
        prefix: 'agy-pool',
        priority: 4,
      },
      {
        type: 'antigravity',
        access_token: 'new-access',
        refresh_token: 'new-refresh',
        aicode_scope_granted: false,
        oauth_provider: 'google',
      }
    );

    expect(mergedAgy).toEqual({
      type: 'antigravity',
      access_token: 'new-access',
      refresh_token: 'new-refresh',
      aicode_scope_granted: false,
      oauth_provider: 'google',
      prefix: 'agy-pool',
      priority: 4,
    });

    const mergedMeta = mergeExistingTokenMetadata(
      'claude',
      {
        api_key: 'old-secret-key',
        dca_token: 'old-dca',
        dca_expired: '2026-01-01',
        dca_expires_at: 100,
        priority: 2,
        proxy_url: 'http://127.0.0.1:9000',
      },
      {
        type: 'meta',
        api_key: 'new-secret-key',
      }
    );

    expect(mergedMeta).toEqual({
      type: 'meta',
      api_key: 'new-secret-key',
      priority: 2,
      proxy_url: 'http://127.0.0.1:9000',
    });
  });
});
