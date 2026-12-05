export type PoolWindow = { usedPercent: number; resetAt: string | null }

export type PoolAccount = {
  name: string
  isDefault: boolean
  fiveHour: PoolWindow | null
  weekly: PoolWindow | null
  observedAt: string | null
  source: 'proxy' | 'probe' | 'none'
}

/** What CCS writes to CCS_SESSION_POOL_FILE (src/cliproxy/accounts/session-pool.ts). */
export type PoolFile = {
  version: number
  updatedAt: string
  proxyOk: boolean
  accounts: PoolAccount[]
}

declare module 'claude-code' {
  interface PluginState {
    'ccs-pool': { pool: PoolFile | null; hidden: boolean }
  }
}
