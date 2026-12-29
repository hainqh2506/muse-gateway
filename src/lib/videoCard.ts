import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'puppeteer-core';
import { dataPath } from './dataDir';
import {
  clickVideoCard,
  endPageFetch,
  mediaDiagnostics,
  otherVideoSources,
  pageFetchProgress,
  readPageFetch,
  startPageFetch,
  videoCardState,
} from './driverPage';

// Lấy file từ trang Muse: mở thẻ video, tải bytes, và ghi bản chẩn đoán khi
// không lấy được. Mỗi lần hỏi trang là một lệnh ngắn, vòng chờ nằm ở phía
// gateway: hủy được ngay, không vướng hạn 3 phút một lệnh của Puppeteer.

/** Các mốc chờ (ms). Để ở một chỗ cho test rút ngắn. */
export const TIMING = {
  pollMs: 500,
  /** Bấm mà trang không phản ứng gì thì đổi cách bấm. */
  silentMs: 20_000,
  /** Đã mở khung xem nhưng không thấy tải: chờ lâu hơn rồi mới đổi cách. */
  reactedMs: 60_000,
  /** Tải bytes: quá lâu không thêm byte nào thì coi là đứng. */
  stallMs: 45_000,
  /** Trang im quá lâu dù Muse đã trả lời: tải lại, phòng khi mất kết nối đẩy. */
  silentReloadMs: 120_000,
  /** Sau khi tải lại trang, bỏ qua dấu hiệu "đang làm" thoáng qua lúc trang dựng. */
  settleMs: 10_000,
  /** Chờ thêm sau lần tải lại trang cuối cùng, để danh sách tin kịp hiện. */
  finalLookMs: 30_000,
  /** Sớm nhất được kết luận Muse bị kẹt. Lượt tốt chậm nhất từng đo: 338 giây (clip 15 giây). */
  stuckMs: 360_000,
  /** Clip dài thì chờ lâu theo: mỗi giây video xin thêm chừng này. */
  stuckPerSecMs: 24_000,
  /** Bấm gửi rồi mà chừng này vẫn không thấy tin của mình: coi là chưa gửi. */
  unsentMs: 60_000,
  /** Tin có file kèm hiện lên chậm hơn: chờ thêm cho mỗi file. */
  unsentPerFileMs: 15_000,
  /** Trần chờ khi trang vẫn ở /thread/new: file tải mãi không xong, hoặc tin đã
   *  hiện mà Muse không nhận. */
  parkedMs: 300_000,
};

/** Từ lúc gửi tới lúc được coi là kẹt, theo số giây video đã xin. */
export const stuckAfterMs = (askedSec: number | null) => Math.max(TIMING.stuckMs, (askedSec ?? 0) * TIMING.stuckPerSecMs);

const FETCH_LIMIT_MS = 10 * 60_000;
const READ_CHUNK = 6 * 1024 * 1024; // chia hết cho 3 để các khúc base64 nối được
const MAX_REPORTS = 20;

/** Tổng thời gian cho việc mở một thẻ video. */
export const openTimeoutMs = () => Math.max(10_000, Number(process.env.MUSE_VIDEO_OPEN_TIMEOUT_MS) || 180_000);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface PageFile {
  bytes: Buffer;
  mime: string;
}

/** Tải một địa chỉ (blob: hoặc http) từ trong trang; còn thêm byte thì còn chờ. */
export async function fetchPageFile(page: Page, src: string, signal: AbortSignal | null = null): Promise<PageFile | null> {
  try {
    for (let attempt = 0; attempt < 2 && !signal?.aborted; attempt++) {
      await page.evaluate(startPageFetch, src);
      const limit = Date.now() + FETCH_LIMIT_MS;
      let got = -1;
      let movedAt = Date.now();
      let wait = 50;
      while (Date.now() < limit && Date.now() - movedAt < TIMING.stallMs && !signal?.aborted) {
        await sleep(wait);
        wait = Math.min(TIMING.pollMs, wait * 2);
        const progress = await page.evaluate(pageFetchProgress);
        if (!progress || progress.state === 'error') break;
        if (progress.state === 'done') {
          const parts: Buffer[] = [];
          for (let at = 0; at < progress.got; at += READ_CHUNK) {
            parts.push(Buffer.from(await page.evaluate(readPageFetch, at, READ_CHUNK), 'base64'));
          }
          return { bytes: Buffer.concat(parts), mime: progress.mime };
        }
        if (progress.got !== got) {
          got = progress.got;
          movedAt = Date.now();
        }
      }
    }
    return null;
  } finally {
    await page.evaluate(endPageFetch).catch(() => {});
  }
}

const WAYS = ['card', 'mouse', 'play', 'download'] as const;
type Way = (typeof WAYS)[number];

async function press(page: Page, id: string, way: Way): Promise<boolean> {
  if (way !== 'mouse') return page.evaluate(clickVideoCard, id, way);
  // Cú bấm chuột thật của trình duyệt, cho trang nào bỏ qua sự kiện giả.
  const card = await page.$(`[data-hatch-video-wrapper][data-hatch-thread-media="${id.replace(/["\\]/g, '\\$&')}"]`);
  if (!card) return false;
  try {
    await card.scrollIntoView();
    await card.click();
    return true;
  } finally {
    await card.dispose();
  }
}

export interface CollectedVideo {
  /** Bytes của file, hoặc địa chỉ http khi trang không cho tải (CORS). */
  file: PageFile | null;
  url: string | null;
  durationSec: number | null;
}

/**
 * Mở thẻ video và lấy file. Đổi cách bấm khi cú trước không có tác dụng; còn
 * thấy đang tải thì chờ tiếp chứ không bấm chồng lên. Hết tổng hạn thì null.
 */
export async function collectVideoCard(
  page: Page,
  id: string,
  options: { signal?: AbortSignal | null; expectedSec?: number | null; timeoutMs?: number } = {},
): Promise<CollectedVideo | null> {
  const { signal = null, expectedSec = null, timeoutMs = openTimeoutMs() } = options;
  const deadline = Date.now() + timeoutMs;
  const alive = () => Date.now() < deadline && !signal?.aborted;
  const skip = await page.evaluate(otherVideoSources, id).catch(() => [] as string[]);
  const look = () => page.evaluate(videoCardState, id, skip, expectedSec).catch(() => null);
  let missingSince: number | null = null;

  for (let turn = 0; alive(); turn++) {
    const way = WAYS[turn % WAYS.length];
    // Thẻ có thể đã tự nạp video, khỏi cần bấm.
    let state = await look();
    const reactedBefore = !!state?.reacted;
    if (!state?.src) {
      const pressed = await press(page, id, way).catch(() => false);
      if (!pressed && state?.found) {
        await sleep(TIMING.pollMs);
        continue;
      }
      if (pressed) console.log(`[MuseDriver] mở thẻ video, lượt ${turn + 1} (${way})`);
    }
    const pressedAt = Date.now();
    for (;;) {
      if (state?.src) {
        const file = await fetchPageFile(page, state.src, signal).catch(() => null);
        if (file) return { file, url: null, durationSec: state.durationSec };
        if (signal?.aborted) return null;
        // Địa chỉ http mà trang không được phép tải vẫn dùng được từ ngoài.
        if (/^https?:/i.test(state.src)) return { file: null, url: state.src, durationSec: state.durationSec };
        console.warn('[MuseDriver] nguồn video của thẻ không đọc được — thử cách khác');
        skip.push(state.src);
        break;
      }
      if (!alive()) return null;
      await sleep(TIMING.pollMs);
      state = await look();
      if (state && !state.found && !state.dialog) {
        missingSince ??= Date.now();
        if (Date.now() - missingSince > TIMING.silentMs) return null;
      } else missingSince = null;
      if (state?.loading || state?.src) continue;
      if (Date.now() - pressedAt > (state?.reacted && !reactedBefore ? TIMING.reactedMs : TIMING.silentMs)) break;
    }
    if (state?.dialog) await page.keyboard.press('Escape').catch(() => {});
  }
  return null;
}

/** Ghi trạng thái media của trang vào <data>/debug, đã lược chữ, địa chỉ và mã. */
export async function saveMediaReport(page: Page, reason: string): Promise<string | null> {
  try {
    const report = await page.evaluate(mediaDiagnostics);
    const dir = dataPath('debug');
    fs.mkdirSync(dir, { recursive: true });
    const old = fs.readdirSync(dir).filter((name) => /^media-\d+\.json$/.test(name)).sort();
    for (const name of old.slice(0, Math.max(0, old.length - MAX_REPORTS + 1))) fs.rmSync(path.join(dir, name), { force: true });
    const file = path.join(dir, `media-${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), reason, ...report }, null, 2));
    console.warn(`[MuseDriver] ${reason} — chẩn đoán: data/debug/${path.basename(file)}`);
    return file;
  } catch (error: any) {
    console.warn('[MuseDriver] không ghi được chẩn đoán:', error?.message);
    return null;
  }
}
