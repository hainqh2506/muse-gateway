import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from './dataDir';
import { assertDialableUrl } from './imageRefs';
import { isMediaFetchError, mediaKindOf } from './mediaResult';
import { adoptMediaFile, holdMedia, MEDIA_DIR, MEDIA_TTL_MS, persistMediaFile, releaseMedia } from './mediaStore';
import type { ChatResult } from './museDriver';
import { taskErrorCode, type TaskErrorCode } from './taskErrors';
import { buildScenePrompt, type ImageRole, type SceneInput, type SceneTransition } from './taskInput';
import { isRetryableTaskError } from './taskQueue';
import {
  type Bridge,
  bridgeOf,
  checkJoin,
  type ClipFormat,
  type ClipInfo,
  type ClipScan,
  type ColorFix,
  extractFrame,
  ffmpegProblem,
  formatOf,
  type JoinCheck,
  needsCrop,
  probeClip,
  scanClip,
  secondsOf,
  stitch,
  StitchError,
} from './videoStitch';

// Video nhiều cảnh: tạo lần lượt từng cảnh trên MỘT chỗ của hàng đợi, cảnh sau
// bắt đầu từ khung cuối của cảnh trước, rồi ghép thành một file. Trạng thái
// từng cảnh nằm trong tasks.json và ảnh đầu vào nằm trên đĩa, nên gateway khởi
// động lại thì chạy tiếp từ cảnh dở.

/**
 * Cách cảnh này nối vào cảnh trước:
 *   cut           sang cảnh khác theo yêu cầu
 *   seamless      liền hình: khung đầu trùng khung cuối cảnh trước, đã bỏ khung trùng
 *   color_matched như seamless, có chỉnh màu nhẹ cho khớp
 *   dissolve      Muse không theo khung đầu dù đã làm lại; che bằng chuyển cảnh mờ
 */
export type JoinKind = 'cut' | 'seamless' | 'color_matched' | 'dissolve';

export interface SceneRecord extends SceneInput {
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  /** Số lượt đã gửi sang Muse cho cảnh này (0 = lấy lại từ việc gốc). */
  attempts: number;
  /** Số lần thử lại vì lỗi hạ tầng. */
  retries: number;
  /** Tên file clip trong kho media. */
  file: string | null;
  clipSec: number | null;
  frames: number;
  inFrame: number;
  /** Điểm cắt cuối (không tính), có khi cảnh sau nối tiếp cảnh này. */
  outFrame: number | null;
  color: ColorFix | null;
  join: { kind: JoinKind; similarity: number | null } | null;
  /** Lượt đầu không khớp khung cầu nối, giữ lại để so với lượt làm lại. */
  candidate: { file: string; similarity: number } | null;
  startSec: number | null;
  endSec: number | null;
  accountId: string | null;
  /** Cuộc chat của cảnh, chỉ ghi khi Muse làm xong mà gateway không lấy được file. */
  threadUrl: string | null;
  error: string | null;
  errorCode: TaskErrorCode | null;
  note: string | null;
}

export interface SceneImage {
  file: string;
  mime: string;
  name: string;
}

export interface ScenePlan {
  common: string;
  ratio: string | null;
  backgroundMusic: boolean;
  images: SceneImage[];
  /** Khung hình đích, chốt theo cảnh đầu tiên làm xong. */
  format: ClipFormat | null;
  /** Số lần gateway khởi động lại khi việc này đang chạy. */
  resumes: number;
}

const MAX_SCENE_RETRIES = 1;
const RETRY_DELAY_MS = 3_000;
const MAX_CLIP_BYTES = 256 * 1024 * 1024;
export const MAX_RESUMES = 5;

const blank = (scene: SceneInput): SceneRecord => ({
  prompt: scene.prompt,
  durationSec: scene.durationSec,
  transition: scene.transition,
  images: scene.images,
  firstFrame: scene.firstFrame,
  status: 'pending',
  attempts: 0,
  retries: 0,
  file: null,
  clipSec: null,
  frames: 0,
  inFrame: 0,
  outFrame: null,
  color: null,
  join: null,
  candidate: null,
  startSec: null,
  endSec: null,
  accountId: null,
  threadUrl: null,
  error: null,
  errorCode: null,
  note: null,
});

export const newScenes = (scenes: SceneInput[]): SceneRecord[] => scenes.map(blank);

const clipPath = (file: string) => path.join(MEDIA_DIR, file);

const isUsable = (scene: SceneRecord) => scene.status === 'succeeded' && !!scene.file && fs.existsSync(clipPath(scene.file));

/**
 * Các cảnh phải tạo lại: cảnh được chỉ định, cảnh chưa có clip dùng được, và
 * mọi cảnh "continue" đứng sau chúng cho tới chỗ "cut" kế tiếp, vì hình của
 * những cảnh đó sinh ra từ khung cuối của cảnh trước.
 */
export function scenesToRedo(scenes: { transition: SceneTransition; usable: boolean }[], index: number | null): number[] {
  const out: number[] = [];
  let chained = false;
  scenes.forEach((scene, i) => {
    if (i === 0 || scene.transition === 'cut') chained = false;
    if (i === index || !scene.usable || chained) {
      out.push(i);
      chained = true;
    }
  });
  return out;
}

export const redoList = (scenes: SceneRecord[], index: number | null) =>
  scenesToRedo(scenes.map((scene) => ({ transition: scene.transition, usable: isUsable(scene) })), index);

// ------------------------------------------------------------ ảnh đầu vào

const WORK_DIR = dataPath('scenes');
const workDir = (taskId: string) => path.join(WORK_DIR, path.basename(taskId));

const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

/** Ghi ảnh đầu vào (data: URL) xuống đĩa, giữ nguyên thứ tự. */
export function saveSceneImages(taskId: string, dataUrls: string[], names: string[]): SceneImage[] {
  fs.mkdirSync(workDir(taskId), { recursive: true });
  return dataUrls.map((url, i) => {
    const comma = url.indexOf(',');
    const mime = url.slice(5, comma).split(';')[0];
    const file = `input-${i}.${EXTENSIONS[mime] ?? 'bin'}`;
    fs.writeFileSync(path.join(workDir(taskId), file), Buffer.from(url.slice(comma + 1), 'base64'));
    return { file, mime, name: names[i] ?? '' };
  });
}

const inputPath = (taskId: string, image: SceneImage) => path.join(workDir(taskId), path.basename(image.file));

export const hasSceneImages = (taskId: string, plan: ScenePlan) =>
  plan.images.every((image) => fs.existsSync(inputPath(taskId, image)));

const loadImage = (taskId: string, image: SceneImage) =>
  `data:${image.mime};base64,${fs.readFileSync(inputPath(taskId, image)).toString('base64')}`;

/** Dọn ảnh đầu vào của việc không còn làm lại được nữa: hồ sơ đã mất, hoặc
 *  xong lâu hơn hạn giữ file media. */
export function sweepSceneInputs(finishedAtOf: (taskId: string) => number | null | undefined): void {
  let names: string[] = [];
  try {
    names = fs.readdirSync(WORK_DIR);
  } catch {
    return;
  }
  for (const name of names) {
    const finishedAt = finishedAtOf(name);
    if (finishedAt === null) continue; // đang chạy
    if (finishedAt !== undefined && Date.now() - finishedAt <= MEDIA_TTL_MS) continue;
    fs.rmSync(workDir(name), { recursive: true, force: true });
  }
}

// ------------------------------------------------------- vòng đời của việc

/** Giữ các clip đã có khỏi bị dọn cho tới khi việc kết thúc. */
export function holdSceneFiles(taskId: string, scenes: SceneRecord[]): void {
  for (const { file, candidate } of scenes) {
    if (file) holdMedia(file, taskId);
    if (candidate) holdMedia(candidate.file, taskId);
  }
}

/** Đưa hồ sơ cảnh về trạng thái chạy tiếp được sau khi gateway khởi động lại. */
export function prepareResume(scenes: SceneRecord[]): void {
  const redo = new Set(redoList(scenes, null));
  scenes.forEach((scene, i) => {
    if (!redo.has(i)) return;
    const { attempts, retries, candidate } = scene;
    // Lượt đang chờ mất theo tiến trình cũ, nhưng clip của lượt trước còn trên
    // đĩa thì vẫn so được, không phải tạo lại cả hai lượt.
    const kept = scene.status === 'running' && candidate && fs.existsSync(clipPath(candidate.file)) ? candidate : null;
    scenes[i] = { ...blank(scene), attempts, retries, candidate: kept };
  });
}

/** Chốt trạng thái cảnh khi việc kết thúc, và thả các clip ra cho kho media quản. */
export function closeScenes(taskId: string, scenes: SceneRecord[]): void {
  for (const scene of scenes) {
    if (scene.status === 'pending' || scene.status === 'running') scene.status = 'cancelled';
    if (scene.candidate) dropClip(scene.candidate.file);
    scene.candidate = null;
  }
  releaseMedia(taskId);
}

const dropClip = (file: string) => fs.rmSync(clipPath(file), { force: true });

/** Bản sao độc lập của một clip, để xoá việc này không làm hỏng việc kia. */
function duplicateClip(file: string): string {
  const copy = `scene-${crypto.randomBytes(8).toString('hex')}${path.extname(file)}`;
  try {
    fs.linkSync(clipPath(file), clipPath(copy));
  } catch {
    fs.copyFileSync(clipPath(file), clipPath(copy));
  }
  return copy;
}

/** Hồ sơ cảnh cho việc làm lại: giữ cảnh còn dùng được, xoá trắng cảnh phải làm. */
export function scenesForRedo(
  source: SceneRecord[],
  redo: number[],
  change: { index: number; prompt: string | null; durationSec: number | null } | null,
): SceneRecord[] {
  return source.map((scene, i) => {
    if (!redo.includes(i)) return { ...scene, attempts: 0, retries: 0, candidate: null, file: duplicateClip(scene.file!) };
    const next = blank(scene);
    if (change?.index === i) {
      next.prompt = change.prompt ?? next.prompt;
      next.durationSec = change.durationSec ?? next.durationSec;
    }
    return next;
  });
}

export function copySceneImages(from: string, to: string, images: SceneImage[]): void {
  fs.mkdirSync(workDir(to), { recursive: true });
  for (const image of images) fs.copyFileSync(inputPath(from, image), inputPath(to, image));
}

const round = (n: number | null) => (n === null ? null : Math.round(n * 1000) / 1000);

export function sceneViews(scenes: SceneRecord[], urlOf: (file: string) => string) {
  return scenes.map((scene, index) => ({
    index,
    status: scene.status,
    transition: scene.transition,
    requested_duration_sec: scene.durationSec,
    duration_sec: round(scene.clipSec),
    start_sec: round(scene.startSec),
    end_sec: round(scene.endSec),
    url: scene.file ? urlOf(scene.file) : null,
    attempts: scene.attempts,
    join: scene.join && { kind: scene.join.kind, similarity: round(scene.join.similarity) },
    thread_url: scene.threadUrl ?? null,
    error: scene.error,
    error_code: scene.errorCode,
    note: scene.note,
  }));
}

// ------------------------------------------------------------- chạy các cảnh

export interface SceneJob {
  taskId: string;
  scenes: SceneRecord[];
  plan: ScenePlan;
  signal: AbortSignal;
  /** false khi việc ghim tài khoản: thử lại cũng chỉ gặp đúng tài khoản đó. */
  mayRetry: boolean;
  generate(request: { prompt: string; images: string[]; durationSec: number; idem: string }): Promise<ChatResult>;
  save(): void;
}

export interface SceneOutcome {
  url: string;
  durationSec: number;
  partial: boolean;
  accountId: string | null;
}

export class SceneError extends Error {
  code: TaskErrorCode;
  threadUrl: string | null;
  constructor(message: string, code: TaskErrorCode, threadUrl: string | null = null) {
    super(message);
    this.code = code;
    this.threadUrl = threadUrl;
  }
}

interface Clip {
  file: string;
  info: ClipInfo;
}

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });

const checkAlive = (signal: AbortSignal) => {
  if (signal.aborted) throw new Error('Đã hủy.');
};

/** Clip Muse trả về dưới dạng file trong kho media; link ngoài thì tải về. */
async function localClip(result: ChatResult, signal: AbortSignal): Promise<string> {
  const media = result.mediaInfo ?? result.media.map((url) => ({ url, kind: mediaKindOf(url), duration_sec: null }));
  const video = media.filter((item) => item.kind === 'video').pop();
  if (!video) throw new Error(`Muse returned no media: ${result.text.slice(0, 300)}`);
  const local = video.url.match(/^(?:https?:\/\/[^/]+)?\/api\/media\/([\w.-]+)$/);
  if (local) return local[1];
  await assertDialableUrl(video.url, false);
  const res = await fetch(video.url, {
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
  });
  if (!res.ok || !res.body) throw new StitchError(`Không tải được clip của Muse (HTTP ${res.status}).`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_CLIP_BYTES) throw new StitchError('Clip của Muse quá lớn.');
    chunks.push(chunk);
  }
  const name = `scene-${crypto.randomBytes(8).toString('hex')}.mp4`;
  persistMediaFile(name, Buffer.concat(chunks));
  return name;
}

async function generateClip(job: SceneJob, index: number, bridgePng: Buffer | null): Promise<Clip> {
  const { scenes, plan, signal } = job;
  const scene = scenes[index];
  const attached: { url: string; role: ImageRole; name: string }[] = [];
  if (bridgePng) attached.push({ url: `data:image/png;base64,${bridgePng.toString('base64')}`, role: 'first_frame', name: '' });
  else if (scene.firstFrame !== null) {
    attached.push({ url: loadImage(job.taskId, plan.images[scene.firstFrame]), role: 'first_frame', name: '' });
  }
  for (const i of scene.images) {
    attached.push({ url: loadImage(job.taskId, plan.images[i]), role: 'reference', name: plan.images[i].name });
  }
  const prompt = buildScenePrompt({
    common: plan.common,
    prompt: scene.prompt,
    durationSec: scene.durationSec,
    ratio: plan.ratio,
    roles: attached.map(({ role }) => role),
    names: attached.map(({ name }) => name),
    backgroundMusic: plan.backgroundMusic,
  });
  for (;;) {
    checkAlive(signal);
    scene.attempts++;
    job.save();
    try {
      const result = await job.generate({
        prompt,
        images: attached.map(({ url }) => url),
        durationSec: scene.durationSec,
        idem: `${job.taskId}:s${index}:a${scene.attempts}`,
      });
      checkAlive(signal);
      const file = await localClip(result, signal);
      checkAlive(signal);
      holdMedia(file, job.taskId);
      scene.accountId = result.accountId ?? null;
      return { file, info: await probeClip(clipPath(file), signal) };
    } catch (error: any) {
      checkAlive(signal);
      const message = String(error?.message || error);
      const transient = error instanceof StitchError || isRetryableTaskError(message);
      if (!job.mayRetry || !transient || scene.retries >= MAX_SCENE_RETRIES) throw error;
      scene.retries++;
      job.save();
      console.warn(`[Scenes] ${job.taskId} cảnh ${index + 1}: ${message.slice(0, 160)} — thử lại`);
      await wait(RETRY_DELAY_MS, signal);
    }
  }
}

/** Ảnh cầu nối từ cảnh trước; chốt luôn điểm cắt cuối của cảnh đó. */
async function openBridge(job: SceneJob, previous: SceneRecord): Promise<{ bridge: Bridge; png: Buffer }> {
  const { plan, signal } = job;
  const file = clipPath(previous.file!);
  const info = await probeClip(file, signal);
  const target = plan.format!;
  const scan = await scanClip(file, info, target, previous.color, signal);
  const bridge = bridgeOf(scan, target.fps, previous.outFrame === null ? undefined : previous.outFrame - 1);
  previous.outFrame = bridge.index + 1;
  return { bridge, png: await extractFrame(file, info, target, bridge.index, previous.color, signal) };
}

function accept(job: SceneJob, scene: SceneRecord, clip: Clip, scan: ClipScan, check: JoinCheck | null, kind: JoinKind | null) {
  scene.file = clip.file;
  scene.clipSec = clip.info.durationSec || secondsOf(scan.frames, job.plan.format!.fps);
  scene.frames = scan.frames;
  scene.inFrame = check?.inFrame ?? 0;
  scene.color = check?.color ?? null;
  scene.join = kind && { kind, similarity: check?.similarity ?? null };
  scene.status = 'succeeded';
  scene.note = needsCrop(clip.info, job.plan.format!)
    ? `Muse trả khung ${clip.info.width}x${clip.info.height}, đã cắt mép cho khớp ${job.plan.format!.width}x${job.plan.format!.height}.`
    : null;
  job.save();
}

async function makeScene(job: SceneJob, index: number): Promise<void> {
  const { scenes, plan, signal } = job;
  const scene = scenes[index];
  const opened = index > 0 && scene.transition === 'continue' ? await openBridge(job, scenes[index - 1]) : null;
  for (;;) {
    let clip: Clip;
    try {
      clip = await generateClip(job, index, opened?.png ?? null);
    } catch (error) {
      if (!scene.candidate || signal.aborted) throw error;
      // Lượt làm lại hỏng nhưng lượt đầu vẫn có clip: dùng nó còn hơn bỏ cả video.
      clip = { file: scene.candidate.file, info: await probeClip(clipPath(scene.candidate.file), signal) };
    }
    plan.format ??= formatOf(clip.info);
    const scan = await scanClip(clipPath(clip.file), clip.info, plan.format, null, signal);
    if (!opened) return accept(job, scene, clip, scan, null, index > 0 ? 'cut' : null);

    const check = checkJoin(opened.bridge, scan, plan.format.fps);
    const first = scene.candidate;
    if (check.matched) {
      scene.candidate = null;
      if (first) dropClip(first.file);
      return accept(job, scene, clip, scan, check, check.color ? 'color_matched' : 'seamless');
    }
    if (!first) {
      console.warn(`[Scenes] ${job.taskId} cảnh ${index + 1}: không theo khung đầu (${check.similarity.toFixed(2)}) — làm lại một lần`);
      scene.candidate = { file: clip.file, similarity: check.similarity };
      job.save();
      continue;
    }
    // Cả hai lượt đều không khớp: lấy lượt giống hơn, che chỗ nối bằng chuyển cảnh mờ.
    scene.candidate = null;
    if (first.file === clip.file) return accept(job, scene, clip, scan, check, 'dissolve');
    if (first.similarity <= check.similarity) {
      dropClip(first.file);
      return accept(job, scene, clip, scan, check, 'dissolve');
    }
    dropClip(clip.file);
    const kept = { file: first.file, info: await probeClip(clipPath(first.file), signal) };
    const keptScan = await scanClip(clipPath(kept.file), kept.info, plan.format, null, signal);
    return accept(job, scene, kept, keptScan, { ...check, similarity: first.similarity }, 'dissolve');
  }
}

/** Tạo các cảnh còn thiếu rồi ghép. Ném `SceneError` nói rõ hỏng ở đâu. */
export async function runScenes(job: SceneJob): Promise<SceneOutcome> {
  const { scenes, plan, signal } = job;
  const problem = await ffmpegProblem();
  if (problem) throw new SceneError(problem, 'internal');
  for (const [index, scene] of scenes.entries()) {
    if (scene.status === 'succeeded') continue;
    checkAlive(signal);
    scene.status = 'running';
    job.save();
    try {
      await makeScene(job, index);
    } catch (error: any) {
      checkAlive(signal);
      const message = String(error?.message || error);
      scene.status = 'failed';
      scene.error = message;
      scene.errorCode = taskErrorCode(message);
      if (isMediaFetchError(error)) scene.threadUrl = error.threadUrl;
      throw new SceneError(`Cảnh ${index + 1}/${scenes.length} (index ${index}) hỏng: ${message}`, scene.errorCode, scene.threadUrl);
    }
  }
  checkAlive(signal);
  const target = plan.format!;
  fs.mkdirSync(workDir(job.taskId), { recursive: true });
  const output = path.join(workDir(job.taskId), 'output.mp4');
  try {
    const result = await stitch(
      scenes.map((scene) => ({
        file: clipPath(scene.file!),
        inFrame: scene.inFrame,
        outFrame: scene.outFrame ?? scene.frames,
        color: scene.color,
        dissolve: scene.join?.kind === 'dissolve',
      })),
      target,
      output,
      signal,
    );
    checkAlive(signal);
    result.spans.forEach((span, i) => Object.assign(scenes[i], span));
    return {
      url: adoptMediaFile(`scenes-${crypto.randomBytes(10).toString('hex')}.mp4`, output),
      durationSec: round(result.durationSec)!,
      partial: scenes.some((scene) => (scene.clipSec ?? 0) < scene.durationSec * 0.8),
      accountId: scenes[scenes.length - 1].accountId,
    };
  } catch (error: any) {
    checkAlive(signal);
    throw new SceneError(`Các cảnh đã xong nhưng ghép video hỏng: ${error?.message || error}`, 'internal');
  } finally {
    fs.rmSync(output, { force: true });
  }
}
