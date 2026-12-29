// Pure scheduling and retry helpers for the async TaskService Fair Queue.
// Kept dependency-free so unit tests can exercise fairness and retry rules
// without a browser or filesystem.

export interface QueuedTaskCandidate {
  id: string;
  owner: string;
  createdAt: number;
}

/**
 * Pick the next queued task using per-owner Fair Round-Robin (FIFO within each
 * owner) while honoring each owner's concurrency cap (0 = unlimited).
 *
 * Returns `{ task, nextLastOwner }`, or `null` if no queued task is eligible
 * right now (e.g. every waiting owner is already at its concurrency limit).
 */
export function pickNextFairTask<T extends QueuedTaskCandidate>(
  queued: T[],
  runningByOwner: Map<string, number>,
  limitByOwner: (owner: string) => number,
  lastOwner: string | null,
): { task: T; nextLastOwner: string } | null {
  if (queued.length === 0) return null;

  // Group eligible tasks by owner, oldest first within each owner.
  const byOwner = new Map<string, T[]>();
  for (const task of queued) {
    const cap = limitByOwner(task.owner);
    const running = runningByOwner.get(task.owner) ?? 0;
    if (cap > 0 && running >= cap) continue;
    const list = byOwner.get(task.owner);
    if (list) list.push(task);
    else byOwner.set(task.owner, [task]);
  }
  if (byOwner.size === 0) return null;

  // Deterministic owner order: oldest waiting task first.
  const owners = [...byOwner.keys()].sort(
    (a, b) => byOwner.get(a)![0].createdAt - byOwner.get(b)![0].createdAt,
  );
  for (const list of byOwner.values()) {
    list.sort((a, b) => a.createdAt - b.createdAt);
  }

  let chosenOwner = owners[0];
  if (lastOwner && owners.length > 1) {
    const idx = owners.indexOf(lastOwner);
    if (idx >= 0) {
      chosenOwner = owners[(idx + 1) % owners.length];
    }
  }

  const task = byOwner.get(chosenOwner)![0];
  return { task, nextLastOwner: chosenOwner };
}

/**
 * True when a task failure looks like a transient infrastructure, network,
 * proxy, or pool-busy error that is worth retrying once on another account.
 * Content-policy rejections, invalid inputs, cancellations, and geo-blocks
 * are NOT auto-retried.
 */
export function isRetryableTaskError(message: string): boolean {
  const m = String(message || '').toLowerCase();
  if (!m) return false;
  if (
    /abort|cancel|invalid|policy|safety|unsafe|violat|prohibit|inappropriate|nội dung|vi phạm|chính sách|not available in your (region|country)|geo.?block|chặn vùng|hạn chế tại (vùng|khu vực|quốc gia)/.test(
      m,
    )
  ) {
    return false;
  }
  return /timeout|econnreset|etimedout|econnrefused|socket|proxy|detached|target closed|session closed|protocol error|execution context|browser has disconnected|net::err|cooldown|tạm bận|không có tài khoản|returned no media|không gửi được tin lên muse|hết thời gian/.test(
    m,
  );
}
