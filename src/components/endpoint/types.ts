// Shared types for the Endpoint & Key page.

export interface KeyAccess {
  restricted: boolean;
  allow: string[];
}

export interface KeyTaskStats {
  total: number;
  succeeded: number;
  failed: number;
  running: number;
  queued: number;
}

// Normalized view model for an API key row.
// `key` is the masked value returned by GET /api/keys; full keys are
// fetched lazily via GET /api/keys?reveal=<id>.
export interface EndpointKey {
  id: string;
  name: string;
  key: string;
  isActive: boolean;
  createdAt: number;
  lastUsedAt?: number;
  access?: KeyAccess;
  maxConcurrent?: number;
  /** Trần clip mỗi ngày đặt riêng; vắng = dùng mặc định chung. */
  dailyLimit?: number;
  usageToday?: { used: number; limit: number; resets_at: string };
  stats?: KeyTaskStats;
}
