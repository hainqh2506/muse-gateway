import { type ApiKeyRecord, apiKeyService } from './apiKeys';
import { dataPath } from './dataDir';
import { readJsonFile, writeJsonAtomic } from './safeJson';

// Trần số clip video mỗi ngày của từng API key. Số đếm nằm riêng ở
// data/key-usage.json, không suy từ danh sách task: task cũ bị dọn và xoá được.
// Đọc, so, ghi trong một mạch đồng bộ nên hai request cùng lúc không vượt trần.

const USAGE_FILE = dataPath('key-usage.json');
const DEFAULT_DAILY_LIMIT = 100;

interface DayUsage {
  /** Ngày theo giờ máy chủ, YYYY-MM-DD. Sang ngày khác thì đếm lại từ 0. */
  day: string;
  used: Record<string, number>;
}

/** Số lượt một task đang giữ của key, để trả lại nếu không dựng được. */
export interface ClipCharge {
  keyId: string;
  day: string;
  clips: number;
}

const two = (n: number) => String(n).padStart(2, '0');
const dayOf = (at: Date) => `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
const nextMidnight = (at: Date) => new Date(at.getFullYear(), at.getMonth(), at.getDate() + 1);

function readUsage(day: string): DayUsage {
  const saved = readJsonFile<DayUsage>(
    USAGE_FILE,
    { day, used: {} },
    (v): v is DayUsage => !!v && typeof v === 'object' && !!(v as DayUsage).used && typeof (v as DayUsage).used === 'object',
  );
  return saved.day === day ? saved : { day, used: {} };
}

/** Trần dùng cho key chưa đặt riêng. 0 = không giới hạn. */
export function defaultDailyLimit(): number {
  const raw = process.env.MUSE_KEY_DAILY_LIMIT?.trim();
  const value = Number(raw);
  return raw && Number.isFinite(value) && value >= 0 ? Math.floor(value) : DEFAULT_DAILY_LIMIT;
}

export class DailyLimitError extends Error {
  readonly code = 'daily_limit';
  readonly retryAfterSec: number;
  constructor(used: number, limit: number, wanted: number, now: Date) {
    const reset = nextMidnight(now);
    super(
      `API key này đã dùng ${used}/${limit} clip video hôm nay, còn ${Math.max(0, limit - used)} lượt; yêu cầu này cần ${wanted}. ` +
        `Lượt đặt lại lúc 00:00 ngày ${two(reset.getDate())}/${two(reset.getMonth() + 1)} (giờ máy chủ).`,
    );
    this.retryAfterSec = Math.max(1, Math.ceil((reset.getTime() - now.getTime()) / 1000));
  }
}

/** So bằng mã thay vì instanceof: Next có thể nạp module này nhiều bản. */
export const isDailyLimitError = (error: any): error is DailyLimitError => error?.code === 'daily_limit';

export function usageToday(key: ApiKeyRecord) {
  const now = new Date();
  return {
    used: readUsage(dayOf(now)).used[key.id] ?? 0,
    limit: key.dailyLimit ?? defaultDailyLimit(),
    resets_at: nextMidnight(now).toISOString(),
  };
}

/** Giữ `clips` lượt của key, hoặc ném `DailyLimitError`. Không có key thì không tính. */
export function takeClips(keyId: string | null | undefined, clips: number): ClipCharge | null {
  const key = keyId ? apiKeyService.list().find((k) => k.id === keyId) : undefined;
  if (!key || clips <= 0) return null;
  const now = new Date();
  const usage = readUsage(dayOf(now));
  const used = usage.used[key.id] ?? 0;
  const limit = key.dailyLimit ?? defaultDailyLimit();
  if (limit > 0 && used + clips > limit) throw new DailyLimitError(used, limit, clips, now);
  usage.used[key.id] = used + clips;
  writeJsonAtomic(USAGE_FILE, usage);
  return { keyId: key.id, day: usage.day, clips };
}

/** Trả lại lượt chưa dùng. Lượt của ngày đã qua thì thôi: số đếm đã về 0. */
export function returnClips(charge: ClipCharge, clips: number): void {
  const today = dayOf(new Date());
  if (clips <= 0 || charge.day !== today) return;
  const usage = readUsage(today);
  usage.used[charge.keyId] = Math.max(0, (usage.used[charge.keyId] ?? 0) - clips);
  writeJsonAtomic(USAGE_FILE, usage);
}
