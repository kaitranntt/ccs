/**
 * Paused token metadata preservation
 *
 * Mirrors CLIProxyAPI's MergeExistingAuthMetadata rules so re-authenticating a
 * paused account keeps operator-configured fields (prefix, priority, headers,
 * proxy_url, etc.) and keeps the refreshed token inside auth-paused/.
 */

import * as fs from 'fs';
import * as path from 'path';
import { getAuthDir } from '../config/path-resolver';
import type { CLIProxyProvider } from '../types';
import { getPausedDir, moveTokenToPaused } from './token-file-ops';

const AUTH_TOKEN_PAYLOAD_KEYS = new Set([
  'access_token',
  'refresh_token',
  'id_token',
  'session_id',
  'expired',
  'last_refresh',
  'expires_in',
  'timestamp',
  'token_type',
  'user_code',
  'verification_uri',
  'verification_uri_complete',
]);

const ANTIGRAVITY_GRANT_KEYS = new Set(['scope', 'aicode_scope_granted']);
const META_CREDENTIAL_KEYS = new Set(['api_key', 'dca_token', 'dca_expired', 'dca_expires_at']);

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJsonObjectIfPresent(filePath: string): Record<string, unknown> | null {
  if (!fs.existsSync(filePath)) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    return isPlainJsonObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function shouldSkipMetadataMergeKey(
  key: string,
  provider: CLIProxyProvider,
  target: Record<string, unknown>
): boolean {
  const normalizedKey = key.trim().toLowerCase();
  if (
    normalizedKey === '__proto__' ||
    normalizedKey === 'constructor' ||
    normalizedKey === 'prototype' ||
    AUTH_TOKEN_PAYLOAD_KEYS.has(normalizedKey)
  ) {
    return true;
  }

  const normalizedType = typeof target.type === 'string' ? target.type.trim().toLowerCase() : '';
  if (provider === 'agy' || normalizedType === 'antigravity') {
    if (ANTIGRAVITY_GRANT_KEYS.has(normalizedKey)) {
      return true;
    }
    if (normalizedKey === 'antigravity_capability_hints' && target.aicode_scope_granted === false) {
      return true;
    }
  }

  if (normalizedType === 'meta') {
    if (META_CREDENTIAL_KEYS.has(normalizedKey)) {
      return true;
    }
  }

  if (
    normalizedKey === 'portal' &&
    Object.prototype.hasOwnProperty.call(target, 'oauth_provider')
  ) {
    return true;
  }
  if (
    normalizedKey === 'oauth_provider' &&
    Object.prototype.hasOwnProperty.call(target, 'portal')
  ) {
    return true;
  }

  return false;
}

/**
 * Carry over operator-configured metadata (prefix, priority, headers, proxy_url, etc.)
 * from an existing paused token file into a freshly re-authenticated token file while
 * keeping newly acquired OAuth credentials and token lifecycle fields intact.
 */
export function mergeExistingTokenMetadata(
  provider: CLIProxyProvider,
  existing: Record<string, unknown>,
  target: Record<string, unknown>
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...target };

  for (const [key, value] of Object.entries(existing)) {
    if (shouldSkipMetadataMergeKey(key, provider, merged)) {
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(merged, key) && merged[key] !== undefined) {
      continue;
    }
    merged[key] = value;
  }

  return merged;
}

/**
 * Preserve paused token metadata and move the freshly written token from auth/ into auth-paused/.
 */
export function preservePausedTokenMetadataAndMove(
  provider: CLIProxyProvider,
  previousTokenFile: string,
  newTokenFile: string
): boolean {
  const authDir = getAuthDir();
  const pausedDir = getPausedDir();
  const newTokenPath = path.join(authDir, newTokenFile);

  if (!fs.existsSync(newTokenPath)) {
    return true;
  }

  const previousPausedPath = path.join(pausedDir, previousTokenFile);
  const destPausedPath = path.join(pausedDir, newTokenFile);
  const tempPath = `${destPausedPath}.tmp.${process.pid}.${Date.now()}`;

  try {
    if (!fs.existsSync(pausedDir)) {
      fs.mkdirSync(pausedDir, { recursive: true, mode: 0o700 });
    }

    const existingMetadata = readJsonObjectIfPresent(previousPausedPath);
    const newTokenData = readJsonObjectIfPresent(newTokenPath);

    if (existingMetadata && newTokenData) {
      const merged = mergeExistingTokenMetadata(provider, existingMetadata, newTokenData);
      fs.writeFileSync(tempPath, JSON.stringify(merged, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tempPath, destPausedPath);
      fs.unlinkSync(newTokenPath);
    } else {
      fs.renameSync(newTokenPath, destPausedPath);
    }

    if (previousPausedPath !== destPausedPath && fs.existsSync(previousPausedPath)) {
      fs.unlinkSync(previousPausedPath);
    }

    return true;
  } catch {
    if (fs.existsSync(tempPath)) {
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // Ignore cleanup failures
      }
    }
    return moveTokenToPaused(newTokenFile);
  }
}
