/**
 * GET /api/bar/analytics on a cold usage cache: the daily load misses its
 * 1.5 s deadline, and the payload must say `warming: true` instead of passing
 * zero-filled windows off as real usage.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import express from 'express';
import type { Server } from 'http';
import type { DailyUsage, HourlyUsage } from '../../../src/web-server/usage/types';

let server: Server | null = null;

async function startRouter(deps: {
  loadDailyUsage: () => Promise<DailyUsage[]>;
  loadHourlyUsage: () => Promise<HourlyUsage[]>;
}): Promise<string> {
  const { createBarRouter } = await import('../../../src/web-server/routes/bar-routes');
  const app = express();
  app.use(
    '/api/bar',
    createBarRouter({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      getAllAccountsSummary: () => ({}) as any,
      getCachedQuota: () => null,
      setCachedQuota: () => {},
      invalidateQuotaCache: () => {},
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fetchAccountQuota: async () => ({}) as any,
      getTodayCostByAccount: () => ({}),
      loadCliproxyDetails: async () => [],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      runHealthChecks: async () => ({}) as any,
      ...deps,
    })
  );
  await new Promise<void>((resolve, reject) => {
    server = app.listen(0, '127.0.0.1');
    server.once('error', reject);
    server.once('listening', () => resolve());
  });
  const addr = server!.address();
  if (!addr || typeof addr === 'string') throw new Error('No server address');
  return `http://127.0.0.1:${addr.port}`;
}

afterEach(async () => {
  const current = server;
  server = null;
  if (current) await new Promise<void>((resolve) => current.close(() => resolve()));
});

const now = new Date();
const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

function dailyRow(): DailyUsage {
  return {
    date: today,
    source: 'claude',
    inputTokens: 10,
    outputTokens: 10,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    cost: 1.5,
    totalCost: 1.5,
    modelsUsed: ['claude-sonnet'],
    modelBreakdowns: [],
  } as unknown as DailyUsage;
}

describe('GET /api/bar/analytics', () => {
  it('flags a cold cache as warming instead of reporting zero usage', async () => {
    const base = await startRouter({
      loadDailyUsage: () => new Promise<DailyUsage[]>(() => {}), // still loading
      loadHourlyUsage: async () => [],
    });
    const res = await fetch(`${base}/api/bar/analytics`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.warming).toBe(true);
    // Shape kept for clients that predate the flag.
    expect(body.allTime).toEqual({ cost: 0, requests: 0 });
    expect(Array.isArray(body.byDay)).toBe(true);
  });

  it('returns real figures with no warming flag once the cache is loaded', async () => {
    const base = await startRouter({
      loadDailyUsage: async () => [dailyRow()],
      loadHourlyUsage: async () => [],
    });
    const body = (await (await fetch(`${base}/api/bar/analytics`)).json()) as Record<
      string,
      unknown
    >;
    expect('warming' in body).toBe(false);
    expect((body.allTime as { cost: number }).cost).toBe(1.5);
  });

  it('keeps a failed load as empty windows, not warming', async () => {
    const base = await startRouter({
      loadDailyUsage: async () => {
        throw new Error('disk read failed');
      },
      loadHourlyUsage: async () => [],
    });
    const body = (await (await fetch(`${base}/api/bar/analytics`)).json()) as Record<
      string,
      unknown
    >;
    expect('warming' in body).toBe(false);
    expect(body.allTime).toEqual({ cost: 0, requests: 0 });
  });
});
