import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// Nối nhiều clip ngắn thành một video liền mạch bằng ffmpeg/ffprobe.
//
// Mọi clip đi qua CÙNG một chuỗi lọc (fps → cỡ khung → màu) lúc đo lẫn lúc
// ghép, nên "khung số N" ở đây luôn là đúng một khung hình. Vị trí cắt tính
// bằng số khung nguyên, tiếng tính bằng mẫu trên cùng mốc đó: nối bao nhiêu
// chỗ thì hình và tiếng cũng không trôi khỏi nhau.

export const AUDIO_RATE = 48_000;
const PROBE_TIMEOUT_MS = 30_000;
const SCAN_TIMEOUT_MS = 120_000;
const STITCH_TIMEOUT_MS = 15 * 60_000;
const MAX_THREADS = '4';
/** Cạnh ngắn của khung dùng để đo; đủ để thấy nhoè, đủ nhỏ để đo nhanh. */
const SCAN_SIDE = 360;
/** Đoạn cuối clip được phép bỏ để tìm khung cầu nối tốt. */
const TAIL_SEC = 0.5;
/** Khung nét bằng từng này so với mặt bằng quanh nó thì coi là đủ nét. */
const SHARP_ENOUGH = 0.85;
/** Đoạn đầu clip sau được xét để tìm khung trùng với ảnh cầu nối. */
const HEAD_SEC = 0.25;
const AUDIO_FADE_SEC = 0.1;
const DISSOLVE_SEC = 0.3;
/** Cân mức tiếng giữa các cảnh, đơn vị dB. */
const SILENT_DB = -60;
const MAX_BOOST_DB = 12;
const MAX_DROP_DB = 6;
const PEAK_DB = -1;

/** Khung hình đích, lấy theo cảnh đầu tiên. */
export interface ClipFormat {
  width: number;
  height: number;
  /** Phân số "24/1", "30000/1001"… */
  fps: string;
  /** Ma trận YUV: bt709 hoặc smpte170m. */
  matrix: string;
}

export interface ClipInfo extends ClipFormat {
  durationSec: number;
  hasAudio: boolean;
}

/** Chỉnh màu nhẹ trong không gian YUV: y' = y·gain + offset, u/v cộng thêm. */
export interface ColorFix {
  gain: number;
  offset: number;
  du: number;
  dv: number;
}

export interface Frame {
  y: Uint8Array;
  u: Uint8Array;
  v: Uint8Array;
  width: number;
  height: number;
}

export interface ClipScan {
  frames: number;
  head: Frame[];
  /** Các khung cuối; phần tử đầu là khung số `tailStart`. */
  tail: Frame[];
  tailStart: number;
}

export const fpsValue = (fps: string): number => {
  const [num, den = 1] = fps.split('/').map(Number);
  return num / den;
};

export const secondsOf = (frames: number, fps: string) => frames / fpsValue(fps);

// ---------------------------------------------------------------- tiến trình

export class StitchError extends Error {}

const ffmpegBin = () => process.env.MUSE_FFMPEG_PATH?.trim() || 'ffmpeg';
const ffprobeBin = () => process.env.MUSE_FFPROBE_PATH?.trim() || 'ffprobe';

interface RunOptions {
  timeoutMs: number;
  signal?: AbortSignal | null;
  onData?: (chunk: Buffer) => void;
}

/** Chạy một lệnh bằng mảng tham số (không qua shell), có hạn giờ và hủy được. */
function run(bin: string, args: string[], { timeoutMs, signal, onData }: RunOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new StitchError('Đã hủy.'));
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const chunks: Buffer[] = [];
    let stderr = '';
    let stopped: string | null = null;
    const stop = (why: string) => {
      stopped ??= why;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => stop(`quá ${Math.round(timeoutMs / 1000)} giây`), timeoutMs);
    const onAbort = () => stop('đã hủy');
    signal?.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    child.stdout.on('data', (chunk: Buffer) => (onData ? onData(chunk) : chunks.push(chunk)));
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    child.on('error', (error) => {
      cleanup();
      reject(new StitchError(`Không chạy được ${path.basename(bin)}: ${error.message}`));
    });
    child.on('close', (code) => {
      cleanup();
      if (stopped) return reject(new StitchError(`${path.basename(bin)} bị dừng: ${stopped}.`));
      if (code !== 0) {
        const why = stderr.trim().split('\n').slice(-2).join(' | ');
        return reject(new StitchError(`${path.basename(bin)} lỗi (mã ${code}): ${why.slice(0, 400)}`));
      }
      resolve(Buffer.concat(chunks));
    });
  });
}

let checkedOk: string | null = null;

/** Lý do máy này chưa ghép được video, hoặc null khi đủ đồ. Gọi lúc nhận
 *  request để từ chối trước khi tốn lượt tạo nào. */
export async function ffmpegProblem(): Promise<string | null> {
  const key = `${ffmpegBin()}\n${ffprobeBin()}`;
  if (checkedOk === key) return null;
  const options = { timeoutMs: 10_000 };
  const fix = 'Cài ffmpeg, hoặc đặt MUSE_FFMPEG_PATH và MUSE_FFPROBE_PATH, rồi gửi lại. Chưa tốn lượt tạo nào.';
  const encoders = await run(ffmpegBin(), ['-hide_banner', '-encoders'], options).catch(() => null);
  if (!encoders) return `\`scenes\` cần ffmpeg để ghép video, nhưng máy chạy gateway không có ffmpeg. ${fix}`;
  if (!/\blibx264\b/.test(encoders.toString())) {
    return `\`scenes\` cần ffmpeg có bộ mã hoá libx264; bản ffmpeg trên máy chạy gateway không có. ${fix}`;
  }
  if (!(await run(ffprobeBin(), ['-version'], options).catch(() => null))) {
    return `\`scenes\` cần ffprobe để đo video, nhưng máy chạy gateway không có ffprobe. ${fix}`;
  }
  checkedOk = key;
  return null;
}

// ------------------------------------------------------------------ đo clip

const MATRICES: Record<string, string> = {
  bt709: 'bt709',
  smpte170m: 'smpte170m',
  bt470bg: 'smpte170m',
};

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

export async function probeClip(file: string, signal?: AbortSignal | null): Promise<ClipInfo> {
  const raw = await run(
    ffprobeBin(),
    ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file],
    { timeoutMs: PROBE_TIMEOUT_MS, signal },
  );
  const { streams = [], format = {} } = JSON.parse(raw.toString() || '{}');
  const video = streams.find((s: any) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (!video?.width || !video?.height) throw new StitchError('File không có hình.');
  const rate = [video.avg_frame_rate, video.r_frame_rate].find((r) => {
    const value = fpsValue(String(r || '0/1'));
    return value >= 10 && value <= 60;
  });
  return {
    width: even(video.width),
    height: even(video.height),
    fps: rate ?? '24/1',
    matrix: MATRICES[video.color_space] ?? (Math.min(video.width, video.height) >= 720 ? 'bt709' : 'smpte170m'),
    durationSec: Number(video.duration) || Number(format.duration) || 0,
    hasAudio: streams.some((s: any) => s.codec_type === 'audio'),
  };
}

export const formatOf = ({ width, height, fps, matrix }: ClipInfo): ClipFormat => ({ width, height, fps, matrix });

/** Tỷ lệ khung lệch quá 2% thì phải cắt mép thay vì kéo giãn. */
export const needsCrop = (clip: ClipFormat, target: ClipFormat) =>
  Math.abs((clip.width / clip.height) / (target.width / target.height) - 1) > 0.02;

const num = (n: number) => String(Math.round(n * 10_000) / 10_000);

/** Chuỗi lọc đưa một clip về khung hình đích — dùng chung cho đo và ghép. */
function normalize(clip: ClipInfo, target: ClipFormat, color: ColorFix | null): string {
  const cover = needsCrop(clip, target);
  const steps = [
    `fps=fps=${target.fps}:start_time=0`,
    `scale=${target.width}:${target.height}:flags=bicubic+accurate_rnd:in_color_matrix=${clip.matrix}:out_color_matrix=${target.matrix}:out_range=tv` +
      (cover ? ':force_original_aspect_ratio=increase' : ''),
    ...(cover ? [`crop=${target.width}:${target.height}`] : []),
    'setsar=1',
    'format=yuv420p',
  ];
  if (color) {
    steps.push(
      `lutyuv=y='clip(val*${num(color.gain)}+${num(color.offset)},16,235)'` +
        `:u='clip(val+${num(color.du)},16,240)':v='clip(val+${num(color.dv)},16,240)'`,
    );
  }
  return steps.join(',');
}

/** Giải mã một lượt, đếm khung và giữ lại vài khung đầu, vài khung cuối. */
export async function scanClip(
  file: string,
  clip: ClipInfo,
  target: ClipFormat,
  color: ColorFix | null = null,
  signal?: AbortSignal | null,
): Promise<ClipScan> {
  const ratio = SCAN_SIDE / Math.min(target.width, target.height);
  const width = even(target.width * ratio);
  const height = even(target.height * ratio);
  const plane = width * height;
  const size = plane * 3;
  const fps = fpsValue(target.fps);
  const keepHead = Math.ceil(HEAD_SEC * fps) + 2;
  const keepTail = Math.ceil(TAIL_SEC * 2 * fps);
  const toFrame = (buf: Buffer): Frame => ({
    y: buf.subarray(0, plane),
    u: buf.subarray(plane, plane * 2),
    v: buf.subarray(plane * 2),
    width,
    height,
  });
  const head: Frame[] = [];
  const tail: Frame[] = [];
  let frames = 0;
  let current = Buffer.alloc(size);
  let filled = 0;
  await run(
    ffmpegBin(),
    [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-threads', MAX_THREADS, '-i', file,
      '-map', '0:v:0', '-an',
      '-vf', `${normalize(clip, target, color)},scale=${width}:${height}:flags=area,format=yuv444p`,
      '-f', 'rawvideo', 'pipe:1',
    ],
    {
      timeoutMs: SCAN_TIMEOUT_MS,
      signal,
      onData: (chunk) => {
        for (let at = 0; at < chunk.length; ) {
          const n = Math.min(size - filled, chunk.length - at);
          chunk.copy(current, filled, at, at + n);
          filled += n;
          at += n;
          if (filled < size) break;
          const frame = toFrame(current);
          if (head.length < keepHead) head.push(frame);
          tail.push(frame);
          if (tail.length > keepTail) tail.shift();
          frames++;
          current = Buffer.alloc(size);
          filled = 0;
        }
      },
    },
  );
  if (!frames) throw new StitchError('Clip không giải mã được khung hình nào.');
  return { frames, head, tail, tailStart: frames - tail.length };
}

/** Ảnh PNG đúng khung số `index`, như khung đó sẽ hiện trong video ghép. */
export async function extractFrame(
  file: string,
  clip: ClipInfo,
  target: ClipFormat,
  index: number,
  color: ColorFix | null = null,
  signal?: AbortSignal | null,
): Promise<Buffer> {
  const png = await run(
    ffmpegBin(),
    [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-threads', MAX_THREADS, '-i', file,
      '-map', '0:v:0', '-an',
      '-vf',
      `${normalize(clip, target, color)},trim=start_frame=${index}:end_frame=${index + 1},` +
        `scale=flags=bicubic+accurate_rnd+full_chroma_int:in_color_matrix=${target.matrix}:in_range=tv:out_range=pc,format=rgb24`,
      '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1',
    ],
    { timeoutMs: SCAN_TIMEOUT_MS, signal },
  );
  if (!png.length) throw new StitchError(`Không trích được khung số ${index}.`);
  return png;
}

// ------------------------------------------------------------ so khung hình

/** Độ nét: phương sai Laplace trên kênh sáng. */
export function sharpness({ y, width, height }: Frame): number {
  let sum = 0;
  let squares = 0;
  let n = 0;
  for (let row = 1; row < height - 1; row++) {
    for (let col = 1; col < width - 1; col++) {
      const i = row * width + col;
      const d = 4 * y[i] - y[i - 1] - y[i + 1] - y[i - width] - y[i + width];
      sum += d;
      squares += d * d;
      n++;
    }
  }
  const mean = sum / n;
  return squares / n - mean * mean;
}

/** Chênh sáng trung bình giữa hai khung (0–255); `fix` là phép chỉnh màu của `b`. */
export function frameDiff(a: Frame, b: Frame, fix: ColorFix | null = null): number {
  const gain = fix?.gain ?? 1;
  const offset = fix?.offset ?? 0;
  let sum = 0;
  for (let i = 0; i < a.y.length; i++) sum += Math.abs(a.y[i] - (b.y[i] * gain + offset));
  return sum / a.y.length;
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[sorted.length >> 1] : 0;
};

/**
 * Khung cầu nối: khung đủ nét, càng sát cuối clip càng tốt. Bỏ qua khung nhoè,
 * khung đen, và mẩu cảnh lạ mà Muse hay chèn ở vài khung cuối. Clip sẽ bị cắt
 * ngay sau khung này, nên không bao giờ có hình giật lùi.
 */
export function pickBridgeFrame(scan: ClipScan, fps: string): number {
  const { tail, tailStart, frames } = scan;
  const allowed = Math.max(1, Math.min(Math.round(TAIL_SEC * fpsValue(fps)), Math.floor(frames / 4)));
  const first = Math.max(0, tail.length - allowed);
  // Nhảy cảnh trong đoạn cuối: khung khác hẳn khung trước, hơn xa nhịp chuyển động thường.
  const steps = tail.slice(1).map((frame, i) => frameDiff(tail[i], frame));
  const jump = Math.max(12, median(steps) * 6);
  let last = tail.length - 1;
  for (let i = first + 1; i < tail.length; i++) {
    if (steps[i - 1] > jump) {
      last = i - 1;
      break;
    }
  }
  const scores = tail.map(sharpness);
  const reference = median(scores.slice(0, last + 1));
  let best = last;
  for (let i = last; i >= first; i--) {
    if (scores[i] >= reference * SHARP_ENOUGH) return tailStart + i;
    if (scores[i] > scores[best]) best = i;
  }
  return tailStart + best;
}

const stats = (values: ArrayLike<number>) => {
  let sum = 0;
  let squares = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    squares += values[i] * values[i];
  }
  const mean = sum / values.length;
  return { mean, std: Math.sqrt(Math.max(0, squares / values.length - mean * mean)) };
};

/** Thu nhỏ kênh sáng bằng trung bình ô, để lệch một hai điểm ảnh không tính. */
function shrink({ y, width, height }: Frame, factor: number) {
  const w = Math.floor(width / factor);
  const h = Math.floor(height / factor);
  const out = new Float64Array(w * h);
  for (let row = 0; row < h * factor; row++) {
    for (let col = 0; col < w * factor; col++) {
      out[Math.floor(row / factor) * w + Math.floor(col / factor)] += y[row * width + col];
    }
  }
  for (let i = 0; i < out.length; i++) out[i] /= factor * factor;
  return { data: out, w, h };
}

/**
 * Độ giống về bố cục giữa hai khung, 0–1 (SSIM trên ảnh nhỏ). Lệch sáng và
 * tương phản đều toàn khung được bù trước, vì chuyện đó chỉnh màu được.
 */
export function similarity(a: Frame, b: Frame): number {
  const A = shrink(a, 5);
  const B = shrink(b, 5);
  const sa = stats(A.data);
  const sb = stats(B.data);
  const gain = sb.std > 1 ? Math.min(2, Math.max(0.5, sa.std / sb.std)) : 1;
  const fitted = B.data.map((v) => (v - sb.mean) * gain + sa.mean);
  const size = 8;
  const c1 = (0.01 * 255) ** 2;
  const c2 = (0.03 * 255) ** 2;
  let total = 0;
  let windows = 0;
  for (let top = 0; top + size <= A.h; top += 4) {
    for (let left = 0; left + size <= A.w; left += 4) {
      let ma = 0, mb = 0, aa = 0, bb = 0, ab = 0;
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
          const i = (top + r) * A.w + left + c;
          const p = A.data[i];
          const q = fitted[i];
          ma += p; mb += q; aa += p * p; bb += q * q; ab += p * q;
        }
      }
      const n = size * size;
      ma /= n; mb /= n;
      const va = aa / n - ma * ma;
      const vb = bb / n - mb * mb;
      const cov = ab / n - ma * mb;
      total += ((2 * ma * mb + c1) * (2 * cov + c2)) / ((ma * ma + mb * mb + c1) * (va + vb + c2));
      windows++;
    }
  }
  return Math.max(0, Math.min(1, total / windows));
}

/** Phép chỉnh đưa màu của `b` về giống `a`; `shift` là độ lệch sáng ban đầu. */
export function colorBetween(a: Frame, b: Frame): ColorFix & { shift: number } {
  const ya = stats(a.y);
  const yb = stats(b.y);
  const gain = yb.std > 4 ? Math.min(1.1, Math.max(0.9, ya.std / yb.std)) : 1;
  return {
    gain,
    offset: ya.mean - yb.mean * gain,
    du: stats(a.u).mean - stats(b.u).mean,
    dv: stats(a.v).mean - stats(b.v).mean,
    shift: ya.mean - yb.mean,
  };
}

/** Dưới mức này coi như Muse không theo khung đầu. Đo trên clip Muse thật:
 *  cùng khung mã hoá lại ≥ 0,99; lệch một khung khi chuyển động nhanh 0,84;
 *  phóng 2% 0,87, phóng 5% 0,62; góc máy khác hoặc cảnh khác dưới 0,2. */
const matchMin = () => {
  const value = Number(process.env.MUSE_SCENE_MATCH_MIN);
  return value > 0 && value < 1 ? value : 0.7;
};
/** Lệch màu quá mức này thì không còn là "chỉnh nhẹ". */
const MAX_LUMA_SHIFT = 20;
const MAX_CHROMA_SHIFT = 12;

export interface Bridge {
  /** Số khung của ảnh cầu nối trong clip trước. */
  index: number;
  frame: Frame;
  /** Nhịp chuyển động (chênh sáng giữa hai khung liền nhau) ở cuối clip trước. */
  motion: number;
}

export function bridgeOf(scan: ClipScan, fps: string, index = pickBridgeFrame(scan, fps)): Bridge {
  const at = Math.min(scan.tail.length - 1, Math.max(0, index - scan.tailStart));
  const before = scan.tail.slice(Math.max(0, at - 6), at + 1);
  return {
    index: scan.tailStart + at,
    frame: scan.tail[at],
    motion: median(before.slice(1).map((frame, i) => frameDiff(before[i], frame))),
  };
}

export interface JoinCheck {
  similarity: number;
  matched: boolean;
  /** Khung đầu tiên của clip sau được giữ lại (đã bỏ khung trùng). */
  inFrame: number;
  color: ColorFix | null;
}

/** So clip mới với ảnh cầu nối: Muse có theo khung đầu không, bỏ mấy khung
 *  trùng, và có cần chỉnh màu không. */
export function checkJoin(bridge: Bridge, scan: ClipScan, fps: string): JoinCheck {
  const { head } = scan;
  const span = Math.min(head.length - 1, Math.max(1, Math.round(HEAD_SEC * fpsValue(fps))));
  let at = 0;
  let best = similarity(bridge.frame, head[0]);
  for (let i = 1; i < span; i++) {
    const score = similarity(bridge.frame, head[i]);
    // Chỉ lùi điểm nối khi khớp hơn rõ rệt (vài khung đầu đen hoặc hỏng).
    if (score > best + 0.02) {
      best = score;
      at = i;
    }
  }
  const { shift, ...color } = colorBetween(bridge.frame, head[at]);
  const chroma = Math.max(Math.abs(color.du), Math.abs(color.dv));
  const matched = best >= matchMin() && Math.abs(shift) <= MAX_LUMA_SHIFT && chroma <= MAX_CHROMA_SHIFT;
  if (!matched) return { similarity: best, matched, inFrame: 0, color: null };
  const tinted = Math.abs(shift) > 1.5 || Math.abs(color.gain - 1) > 0.02 || chroma > 1;
  const fix = tinted ? color : null;
  // Khung khớp chính là ảnh cầu nối vẽ lại: bỏ. Nếu nó đã nhích sang khung kế
  // tiếp thì giữ. Sau đó bỏ thêm các khung đứng hình ở đầu clip.
  let inFrame = at;
  if (frameDiff(bridge.frame, head[at], color) <= Math.max(2.5, bridge.motion * 0.5)) {
    inFrame++;
    while (bridge.motion > 0.5 && inFrame < span && frameDiff(head[inFrame - 1], head[inFrame]) < bridge.motion * 0.2) {
      inFrame++;
    }
  }
  return { similarity: best, matched, inFrame: Math.min(inFrame, scan.frames - 1), color: fix };
}

// --------------------------------------------------------------------- ghép

export interface Segment {
  file: string;
  /** Khung đầu (tính cả) và khung cuối (không tính) được dùng của clip. */
  inFrame: number;
  outFrame: number;
  color: ColorFix | null;
  /** Nối vào đoạn trước bằng chuyển cảnh mờ thay vì nối cứng. */
  dissolve: boolean;
}

export interface StitchResult {
  frames: number;
  durationSec: number;
  /** Chỗ của từng đoạn trong video ghép, tính bằng giây. */
  spans: { startSec: number; endSec: number }[];
}

interface Placed extends Segment {
  clip: ClipInfo;
  /** Vị trí khung đầu của đoạn trong video ghép. */
  start: number;
  /** Số khung chồng lên đoạn trước. */
  overlap: number;
}

/** Xếp các đoạn lên trục thời gian, đơn vị khung. */
export function layout<T extends Segment>(segments: T[], fps: string): (T & { start: number; overlap: number })[] {
  const wanted = Math.max(1, Math.round(DISSOLVE_SEC * fpsValue(fps)));
  let end = 0;
  return segments.map((segment, i) => {
    const length = segment.outFrame - segment.inFrame;
    if (length < 1) throw new StitchError(`Đoạn ${i + 1} không còn khung nào sau khi cắt.`);
    const previous = i ? segments[i - 1].outFrame - segments[i - 1].inFrame : 0;
    const overlap = i && segment.dissolve ? Math.min(wanted, previous >> 2, length >> 2) : 0;
    const start = end - overlap;
    end = start + length;
    return { ...segment, start, overlap };
  });
}

async function readPcm(file: string, signal?: AbortSignal | null): Promise<Float32Array> {
  const raw = await run(
    ffmpegBin(),
    [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', file, '-map', '0:a:0', '-vn',
      '-af', `aresample=${AUDIO_RATE}:async=1:first_pts=0,aformat=sample_fmts=flt:channel_layouts=stereo`,
      '-f', 'f32le', 'pipe:1',
    ],
    { timeoutMs: SCAN_TIMEOUT_MS, signal },
  );
  return new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + (raw.byteLength & ~7)));
}

const db = (power: number) => 10 * Math.log10(power + 1e-12);

/** Mức tiếng (dB) của phần được dùng: trung bình các cửa sổ 0,4 giây, bỏ
 *  khoảng lặng để cảnh nhiều quãng nghỉ không bị coi là nhỏ tiếng. */
function measureLevel(samples: Float32Array): { level: number; peak: number } | null {
  const size = Math.round(AUDIO_RATE * 0.4) * 2;
  const powers: number[] = [];
  let peak = 0;
  for (let from = 0; from < samples.length; from += size) {
    const to = Math.min(samples.length, from + size);
    let sum = 0;
    for (let i = from; i < to; i++) {
      sum += samples[i] * samples[i];
      peak = Math.max(peak, Math.abs(samples[i]));
    }
    powers.push(sum / (to - from));
  }
  const mean = (list: number[]) => list.reduce((a, b) => a + b, 0) / list.length;
  const heard = powers.filter((power) => db(power) > SILENT_DB);
  if (!heard.length) return null;
  const floor = mean(heard) / 10;
  return { level: db(mean(heard.filter((power) => power >= floor))), peak };
}

/**
 * Hệ số âm lượng cho từng đoạn để các cảnh to bằng nhau. Kéo cảnh nhỏ lên theo
 * cảnh to nhất, tối đa 12 dB và không vượt đỉnh; cảnh nào không kéo lên nổi thì
 * các cảnh kia hạ bớt, tối đa 6 dB. Đoạn gần như im lặng để nguyên.
 */
export function levelGains(used: Float32Array[]): number[] {
  const measured = used.map(measureLevel);
  const heard = measured.filter((m) => m !== null);
  if (heard.length < 2) return used.map(() => 1);
  const reach = (m: { level: number; peak: number }) =>
    m.level + Math.min(MAX_BOOST_DB, Math.max(0, PEAK_DB - 20 * Math.log10(m.peak)));
  const loudest = Math.max(...heard.map((m) => m.level));
  const target = Math.max(loudest - MAX_DROP_DB, Math.min(loudest, ...heard.map(reach)));
  return measured.map((m) => (m ? 10 ** ((Math.min(target, reach(m)) - m.level) / 20) : 1));
}

/**
 * Trộn tiếng của các đoạn vào một dải duy nhất, mỗi mẫu đặt theo mốc khung
 * hình. Chỗ nối cứng mờ chéo ~0,1 giây bằng phần tiếng dư ngoài điểm cắt của
 * hai clip, nên không rút ngắn dải tiếng. Clip không có tiếng thì là im lặng.
 */
export function mixAudio(
  placed: { inFrame: number; outFrame: number; start: number; overlap: number }[],
  pcm: Float32Array[],
  fps: string,
): Float32Array {
  const at = (frame: number) => Math.round((frame / fpsValue(fps)) * AUDIO_RATE);
  const last = placed[placed.length - 1];
  const total = at(last.start + last.outFrame - last.inFrame);
  const out = new Float32Array(total * 2);
  const fade = Math.round(AUDIO_FADE_SEC * AUDIO_RATE);
  // Cửa sổ chuyển tiếng ở đầu mỗi đoạn, theo mẫu trong video ghép.
  const windows = placed.map((segment, i) => {
    const start = at(segment.start);
    if (i === 0) return [0, 0];
    if (segment.overlap) return [start, at(segment.start + segment.overlap)];
    const previous = placed[i - 1];
    const spare = Math.max(0, pcm[i - 1].length / 2 - at(previous.outFrame));
    const lead = Math.min(fade / 2, at(segment.inFrame));
    return [start - lead, start + Math.min(fade - lead, spare)];
  });
  const edge = Math.round(AUDIO_RATE * 0.005);
  placed.forEach((segment, i) => {
    const source = pcm[i];
    const shift = at(segment.inFrame) - at(segment.start);
    const [fadeIn0, fadeIn1] = windows[i];
    const [fadeOut0, fadeOut1] = windows[i + 1] ?? [total, total];
    // Không có phần dư để mờ chéo: vuốt 5 ms mỗi bên cho khỏi lụp bụp.
    const hardIn = i > 0 && fadeIn1 - fadeIn0 < edge * 2;
    const hardOut = i < placed.length - 1 && fadeOut1 - fadeOut0 < edge * 2;
    const from = hardIn ? at(segment.start) : fadeIn0;
    const to = Math.min(total, hardOut ? at(placed[i + 1].start) : fadeOut1);
    for (let n = Math.max(0, from); n < to; n++) {
      const s = n + shift;
      if (s < 0 || s * 2 + 1 >= source.length) continue;
      let gain = 1;
      if (hardIn) gain = Math.min(1, (n - from) / edge);
      else if (n < fadeIn1) gain = Math.sin(((n - fadeIn0) / (fadeIn1 - fadeIn0)) * (Math.PI / 2));
      if (hardOut) gain *= Math.min(1, (to - n) / edge);
      else if (n >= fadeOut0 && fadeOut1 > fadeOut0) gain *= Math.cos(((n - fadeOut0) / (fadeOut1 - fadeOut0)) * (Math.PI / 2));
      out[n * 2] += source[s * 2] * gain;
      out[n * 2 + 1] += source[s * 2 + 1] * gain;
    }
  });
  return out;
}

function wavFile(samples: Float32Array): Buffer {
  const buffer = Buffer.alloc(44 + samples.length * 2);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + samples.length * 2, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(2, 22);
  buffer.writeUInt32LE(AUDIO_RATE, 24);
  buffer.writeUInt32LE(AUDIO_RATE * 4, 28);
  buffer.writeUInt16LE(4, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) {
    buffer.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), 44 + i * 2);
  }
  return buffer;
}

function videoGraph(placed: Placed[], target: ClipFormat): string {
  const chains: string[] = [];
  const order: string[] = [];
  placed.forEach((segment, i) => {
    const tail = placed[i + 1]?.overlap ?? 0;
    const { inFrame, outFrame, overlap } = segment;
    const cuts: [string, number, number][] = [];
    if (overlap) cuts.push([`h${i}`, inFrame, inFrame + overlap]);
    cuts.push([`b${i}`, inFrame + overlap, outFrame - tail]);
    if (tail) cuts.push([`t${i}`, outFrame - tail, outFrame]);
    const base = `[${i}:v:0]${normalize(segment.clip, target, segment.color)}`;
    chains.push(cuts.length > 1 ? `${base},split=${cuts.length}${cuts.map(([name]) => `[${name}s]`).join('')}` : `${base}[b${i}s]`);
    for (const [name, a, b] of cuts) {
      chains.push(`[${name}s]trim=start_frame=${a}:end_frame=${b},setpts=PTS-STARTPTS[${name}]`);
    }
    if (overlap) {
      const mix = `(N+1)/${overlap + 1}`;
      chains.push(`[t${i - 1}][h${i}]blend=all_expr='A*(1-${mix})+B*${mix}'[x${i}]`);
      order.push(`[x${i}]`);
    }
    order.push(`[b${i}]`);
  });
  chains.push(`${order.join('')}concat=n=${order.length}:v=1:a=0,setpts=N/(${target.fps})/TB,format=yuv420p[v]`);
  return chains.join(';');
}

/** Mỗi lúc chỉ mã hoá một video, để nhiều việc xong cùng lúc không giành CPU. */
let encoding: Promise<unknown> = Promise.resolve();

/** Ghép các đoạn thành một file mp4 (H.264 yuv420p, AAC, faststart), rồi đo lại
 *  file vừa ghép: sai số khung hoặc hình và tiếng lệch quá một khung là lỗi. */
export async function stitch(
  segments: Segment[],
  target: ClipFormat,
  outFile: string,
  signal?: AbortSignal | null,
): Promise<StitchResult> {
  const clips: ClipInfo[] = [];
  const pcm: Float32Array[] = [];
  for (const { file } of segments) {
    const clip = await probeClip(file, signal);
    clips.push(clip);
    pcm.push(clip.hasAudio ? await readPcm(file, signal) : new Float32Array(0));
  }
  const placed = layout(segments.map((segment, i) => ({ ...segment, clip: clips[i] })), target.fps);
  const last = placed[placed.length - 1];
  const frames = last.start + last.outFrame - last.inFrame;
  const sample = (frame: number) => Math.round((frame / fpsValue(target.fps)) * AUDIO_RATE) * 2;
  const gains = levelGains(placed.map((p, i) => pcm[i].subarray(sample(p.inFrame), sample(p.outFrame))));
  gains.forEach((gain, i) => {
    if (gain !== 1) pcm[i] = pcm[i].map((value) => value * gain);
  });
  const wav = `${outFile}.wav`;
  fs.writeFileSync(wav, wavFile(mixAudio(placed, pcm, target.fps)));
  try {
    const job = encoding.then(() =>
      run(
        ffmpegBin(),
        [
          '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
          ...segments.flatMap(({ file }) => ['-threads', '2', '-i', file]),
          '-i', wav,
          '-filter_complex_threads', '2',
          '-filter_complex', videoGraph(placed, target),
          '-map', '[v]', '-map', `${segments.length}:a:0`,
          '-r', target.fps,
          '-c:v', 'libx264', '-preset', 'medium', '-crf', '17', '-pix_fmt', 'yuv420p', '-threads', MAX_THREADS,
          '-colorspace', target.matrix, '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
          '-c:a', 'aac', '-b:a', '192k',
          '-movflags', '+faststart', '-f', 'mp4', outFile,
        ],
        { timeoutMs: STITCH_TIMEOUT_MS, signal },
      ),
    );
    encoding = job.catch(() => {});
    await job;
  } finally {
    fs.rmSync(wav, { force: true });
  }
  await verify(outFile, frames, target.fps, signal);
  return {
    frames,
    durationSec: secondsOf(frames, target.fps),
    spans: placed.map((p) => ({
      startSec: secondsOf(p.start, target.fps),
      endSec: secondsOf(p.start + p.outFrame - p.inFrame, target.fps),
    })),
  };
}

async function verify(file: string, frames: number, fps: string, signal?: AbortSignal | null): Promise<void> {
  const raw = await run(
    ffprobeBin(),
    ['-v', 'error', '-count_packets', '-show_entries', 'stream=codec_type,nb_read_packets,duration', '-of', 'json', file],
    { timeoutMs: PROBE_TIMEOUT_MS, signal },
  );
  const streams: any[] = JSON.parse(raw.toString()).streams ?? [];
  const video = streams.find((s) => s.codec_type === 'video');
  const audio = streams.find((s) => s.codec_type === 'audio');
  if (Number(video?.nb_read_packets) !== frames) {
    throw new StitchError(`Video ghép có ${video?.nb_read_packets ?? 0} khung, đáng ra ${frames}.`);
  }
  const drift = Math.abs(Number(audio?.duration) - secondsOf(frames, fps));
  if (!(drift < 1 / fpsValue(fps))) throw new StitchError(`Hình và tiếng trong video ghép lệch ${drift.toFixed(3)} giây.`);
}
