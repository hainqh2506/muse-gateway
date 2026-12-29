import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from './dataDir';
import { apiKeyService } from './apiKeys';
import { assertDialableUrl } from './imageRefs';
import { type ClipCharge, returnClips, takeClips } from './keyQuota';
import { isMediaFetchError, mediaKindOf, type MediaInfo, withOrigin, noMediaMessage } from './mediaResult';
import { MEDIA_DIR, MEDIA_TTL_MS } from './mediaStore';
import type { ChatResult } from './museDriver';
import { baseKind, type ModelKind } from './modelKind';
import { musePool } from './musePool';
import { readJsonFile, writeJsonAtomic } from './safeJson';
import { settingsService } from './settings';
import {
  closeScenes,
  copySceneImages,
  hasSceneImages,
  holdSceneFiles,
  MAX_RESUMES,
  newScenes,
  prepareResume,
  redoList,
  runScenes,
  saveSceneImages,
  SceneError,
  type ScenePlan,
  type SceneRecord,
  scenesForRedo,
  sceneViews,
  sweepSceneInputs,
} from './sceneRunner';
import { taskErrorCode, type TaskErrorCode } from './taskErrors';
import { buildTaskPrompt, type RedoInput, signWebhook, type TaskInput } from './taskInput';
import { isRetryableTaskError, pickNextFairTask } from './taskQueue';

// Background jobs behind /v1/tasks: a video takes minutes, longer than most
// HTTP clients and proxies will hold a request open. Tasks survive in
// data/tasks.json so a finished result stays readable after a restart.

export type TaskStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

interface TaskRecord {
  id: string;
  /** `chat` = a media generation seen on /v1/chat/completions, tracked so
   *  the dashboard shows it too. `mcp` = started through the MCP endpoint.
   *  `bot` = submitted by the built-in Telegram bot.
   *  Absent on records from before it existed. */
  source?: 'api' | 'chat' | 'mcp' | 'bot';
  status: TaskStatus;
  model: string;
  /** Output the model promised. Absent on records from before it existed. */
  kind?: ModelKind;
  prompt: string;
  durationSec: number | null;
  newChat: boolean;
  thread: string | null;
  account: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  text: string | null;
  media: MediaInfo[];
  partial: boolean;
  threadUrl: string | null;
  accountId: string | null;
  error: string | null;
  owner: string;
  origin: string;
  idempotencyKey: string | null;
  webhookUrl: string | null;
  webhookSecret: string | null;
  /** Local callers may notify a service on their own machine or LAN. */
  webhookAllowPrivate: boolean;
  webhookStatus: 'pending' | 'delivered' | 'failed' | null;
  /** Number of automatic retries performed after transient failures. */
  retryCount?: number;
  /** What the caller asked for, before the prompt was dressed for Muse —
   *  enough to run it again. Absent on chat-tracked and older records. */
  request?: {
    model: string;
    prompt: string;
    ratio: string | null;
    durationSec: number | null;
    /** Images asked for in the one request (absent = 1). */
    count?: number;
    /** Voice settings for speech tasks (absent = defaults). */
    voice?: string | null;
    language?: string | null;
    speed?: number | null;
    /** Reference files sent. They aren't kept, so such a task can't be
     *  rerun from the dashboard. */
    imageCount: number;
    /** The task whose result this one edits (source_task). */
    sourceTask?: string | null;
  };
  /** Vì sao hỏng, dạng mã. Vắng thì suy từ câu lỗi. */
  errorCode?: TaskErrorCode | null;
  /** Dấu vân tay request, để nhận ra Idempotency-Key dùng lại cho nội dung khác. */
  requestHash?: string | null;
  /** Video nhiều cảnh: từng cảnh và phần thiết lập chung. */
  scenes?: SceneRecord[];
  scenePlan?: ScenePlan;
  /** API key đã gửi việc này. Tên key trùng nhau được nên phải ghi riêng mã. */
  keyId?: string | null;
  /** Lượt trong ngày của key mà việc này đang giữ. */
  charge?: ClipCharge | null;
  /** Khoá chống trùng của lượt gọi qua chat completions. */
  chatIdem?: string | null;
}

/** What a source_task resolves to: where to continue and what to attach. */
export interface SourceRefs {
  model: string;
  thread: string;
  account: string;
  /** data: URLs of the source task's output images, in its order. */
  images: string[];
}

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

/** A result URL this gateway served (…/api/media/<file>) → its file on disk. */
function localMediaFile(url: string): string | null {
  const m = url.match(/\/api\/media\/([^/?#]+)/);
  if (!m) return null;
  const name = decodeURIComponent(m[1]);
  if (name !== path.basename(name)) return null;
  return path.join(MEDIA_DIR, name);
}

export interface TaskContext {
  owner: string;
  /** API key để tính lượt trong ngày; vắng = không tính. */
  keyId?: string | null;
  origin: string;
  ua: string | null;
  allowPrivate: boolean;
  /** Which surface started it; defaults to the REST API. */
  source?: 'api' | 'mcp' | 'bot';
}

const TASKS_FILE = dataPath('tasks.json');
const MAX_FINISHED_TASKS = 500;
const MAX_TASK_RETRIES = 1;
const RETRY_DELAY_MS = 3_000;
const WEBHOOK_TIMEOUT_MS = 10_000;
const WEBHOOK_RETRY_DELAYS_MS = [0, 5_000, 30_000];

const isFinished = (task: TaskRecord) =>
  task.status === 'succeeded' || task.status === 'failed' || task.status === 'cancelled';

const seconds = (ms: number | null) => (ms === null ? null : Math.floor(ms / 1000));

/** Typical render duration fallback (seconds) by kind when no history exists. */
function defaultDurationSecFor(kind: ModelKind): number {
  if (kind === 'video') return 120;
  if (kind === 'image') return 35;
  if (kind === 'audio') return 30;
  return 15;
}

/** Số lượt tạo còn phải chờ: số cảnh chưa xong, hoặc 1 với việc thường. */
const scenesLeft = (task: TaskRecord) =>
  task.scenes ? task.scenes.filter((scene) => scene.status !== 'succeeded').length : 1;

/** Số lượt được trả lại khi việc kết thúc: phần Muse chưa dựng ra gì. Hủy khi
 *  đang chạy thì không trả, vì lượt đó vẫn tiếp tục bên Muse. */
function unusedClips(task: TaskRecord, status: TaskStatus): number {
  if (!task.charge || status === 'succeeded') return 0;
  const rendered = (code: TaskErrorCode | null | undefined) => code === 'media_fetch_failed';
  if (!task.scenes) {
    if (status === 'cancelled') return task.status === 'queued' ? task.charge.clips : 0;
    return rendered(task.errorCode ?? (task.error ? taskErrorCode(task.error) : null)) ? 0 : task.charge.clips;
  }
  const unbuilt = task.scenes.filter(
    (scene) => scene.status !== 'succeeded' && !(scene.status === 'running' && status === 'cancelled') && !rendered(scene.errorCode),
  );
  return Math.min(task.charge.clips, unbuilt.length);
}

/** Public shape — the webhook secret, owner and origin never leave here. */
export function taskView(task: TaskRecord, etaSeconds?: number | null, queuePosition?: number | null) {
  const final = task.media[task.media.length - 1] ?? null;
  const kind = task.kind ?? baseKind(task.model);
  let eta: number | null = etaSeconds ?? null;
  if (eta === null && !isFinished(task) && task.scenes) {
    eta = Math.max(30, defaultDurationSecFor(kind) * scenesLeft(task) * Math.max(1, queuePosition ?? 1));
  }
  if (eta === null && !isFinished(task)) {
    const typical = defaultDurationSecFor(kind);
    const elapsed = task.startedAt ? Math.max(0, Math.floor((Date.now() - task.startedAt) / 1000)) : 0;
    const posFactor = task.status === 'queued' && queuePosition && queuePosition > 1 ? queuePosition : 1;
    eta = Math.max(10, typical * posFactor - elapsed);
  }
  const expiresAt =
    task.status === 'succeeded' && task.finishedAt
      ? new Date(task.finishedAt + MEDIA_TTL_MS).toISOString()
      : null;
  return {
    id: task.id,
    object: 'task',
    source: task.source ?? 'api',
    status: task.status,
    model: task.model,
    kind,
    created_at: seconds(task.createdAt),
    started_at: seconds(task.startedAt),
    finished_at: seconds(task.finishedAt),
    queue_position: task.status === 'queued' ? (queuePosition ?? null) : null,
    eta_seconds: isFinished(task) ? 0 : eta,
    expires_at: expiresAt,
    retry_count: task.retryCount ?? 0,
    requested_duration_sec: task.durationSec,
    url: final?.url ?? null,
    duration_sec: final?.duration_sec ?? null,
    media: task.media,
    partial: task.partial,
    text: task.text,
    thread_url: task.threadUrl,
    account_id: task.accountId,
    source_task: task.request?.sourceTask ?? null,
    error: task.error,
    error_code: task.error ? task.errorCode ?? taskErrorCode(task.error) : null,
    webhook_status: task.webhookStatus,
    ...(task.scenes
      ? { scenes: sceneViews(task.scenes, (file) => withOrigin(`/api/media/${file}`, task.origin)) }
      : {}),
  };
}

interface PendingPayload {
  /** null với việc nhiều cảnh: mọi thứ cần để chạy nằm trong hồ sơ. */
  input: TaskInput | null;
  images: string[];
  ua: string | null;
}

export class TaskService {
  private tasks: Map<string, TaskRecord> | null = null;
  private controllers = new Map<string, AbortController>();
  private pendingPayloads = new Map<string, PendingPayload>();
  private lastScheduledOwner: string | null = null;
  private drainScheduled = false;

  private store(): Map<string, TaskRecord> {
    if (this.tasks) return this.tasks;
    const saved = readJsonFile<TaskRecord[]>(TASKS_FILE, [], (v): v is TaskRecord[] => Array.isArray(v));
    this.tasks = new Map(saved.map((task) => [task.id, task]));
    let resumed = 0;
    for (const task of this.tasks.values()) {
      if (isFinished(task)) continue;
      if (task.scenes && task.scenePlan) {
        if (this.resumeScenes(task, task.scenes, task.scenePlan)) resumed++;
        continue;
      }
      // Queued tasks with no ephemeral in-memory images can safely resume after a restart.
      if (task.status === 'queued' && task.request && task.request.imageCount === 0) {
        this.pendingPayloads.set(task.id, {
          input: {
            model: task.request.model,
            prompt: task.request.prompt,
            images: [],
            durationSec: task.request.durationSec,
            ratio: task.request.ratio,
            count: task.request.count ?? 1,
            voice: task.request.voice ?? null,
            language: task.request.language ?? null,
            speed: task.request.speed ?? null,
            newChat: task.newChat,
            thread: task.thread,
            account: task.account,
            sourceTask: task.request.sourceTask ?? null,
            sourceIndex: null,
            idempotencyKey: task.idempotencyKey,
            webhookUrl: task.webhookUrl,
            webhookSecret: task.webhookSecret,
          },
          images: [],
          ua: null,
        });
        resumed++;
      } else {
        // Work already in flight died with the previous process and can't be collected.
        this.finish(task, 'failed', { error: 'Gateway restarted while this task was running.' });
      }
    }
    if (resumed > 0) {
      console.log(`[Tasks] resumed ${resumed} queued task(s) after restart`);
      this.scheduleDrain();
    }
    return this.tasks;
  }

  /** Xếp lại việc nhiều cảnh dở dang: cảnh đã xong giữ nguyên, chạy tiếp từ cảnh dở. */
  private resumeScenes(task: TaskRecord, scenes: SceneRecord[], plan: ScenePlan): boolean {
    if (task.status === 'running') plan.resumes++;
    if (plan.resumes > MAX_RESUMES) {
      this.finish(task, 'failed', { error: `Gateway khởi động lại quá ${MAX_RESUMES} lần khi đang làm video này.` });
      return false;
    }
    if (!hasSceneImages(task.id, plan)) {
      this.finish(task, 'failed', { error: 'Gateway khởi động lại và không còn ảnh đầu vào của video này trên đĩa.' });
      return false;
    }
    prepareResume(scenes);
    holdSceneFiles(task.id, scenes);
    task.status = 'queued';
    this.pendingPayloads.set(task.id, { input: null, images: [], ua: null });
    return true;
  }

  /** Total concurrent task slots the pool can reasonably drive right now. */
  private poolCapacity(): number {
    try {
      const state = musePool.getState();
      const eligible = state.accounts.filter((a) => a.enabled && a.cooldownRemainingMs <= 0).length;
      const lanes = Math.max(1, settingsService.get().lanesPerAccount || 1);
      return Math.max(1, eligible * lanes);
    } catch {
      return 1;
    }
  }

  /** 1-based queue position for a queued task, or null if not queued. */
  queuePositionOf(id: string): number | null {
    const queued = [...this.store().values()]
      .filter((t) => t.status === 'queued')
      .sort((a, b) => a.createdAt - b.createdAt);
    const idx = queued.findIndex((t) => t.id === id);
    return idx >= 0 ? idx + 1 : null;
  }

  /** Public view populated with live queue_position. */
  view(task: TaskRecord) {
    const pos = task.status === 'queued' ? this.queuePositionOf(task.id) : null;
    return taskView(task, null, pos);
  }

  private scheduleDrain(delayMs = 0) {
    if (delayMs > 0) {
      const t = setTimeout(() => this.drainQueue(), delayMs);
      t.unref?.();
      return;
    }
    if (this.drainScheduled) return;
    this.drainScheduled = true;
    queueMicrotask(() => {
      this.drainScheduled = false;
      this.drainQueue();
    });
  }

  private drainQueue() {
    const capacity = this.poolCapacity();
    const all = [...this.store().values()];
    let runningCount = 0;
    const runningByOwner = new Map<string, number>();
    const queued: TaskRecord[] = [];

    for (const t of all) {
      if (t.status === 'running' && t.source !== 'chat') {
        runningCount++;
        runningByOwner.set(t.owner, (runningByOwner.get(t.owner) ?? 0) + 1);
      } else if (t.status === 'queued' && this.pendingPayloads.has(t.id)) {
        queued.push(t);
      }
    }

    while (runningCount < capacity && queued.length > 0) {
      const pick = pickNextFairTask(
        queued,
        runningByOwner,
        (owner) => apiKeyService.maxConcurrentForOwner(owner),
        this.lastScheduledOwner,
      );
      if (!pick) break;
      const { task, nextLastOwner } = pick;
      this.lastScheduledOwner = nextLastOwner;
      const idx = queued.findIndex((t) => t.id === task.id);
      if (idx >= 0) queued.splice(idx, 1);
      const payload = this.pendingPayloads.get(task.id);
      if (!payload) continue;
      runningCount++;
      runningByOwner.set(task.owner, (runningByOwner.get(task.owner) ?? 0) + 1);
      void this.run(task, payload);
    }
  }

  private save() {
    const all = [...this.store().values()].sort((a, b) => b.createdAt - a.createdAt);
    const finished = all.filter(isFinished);
    for (const task of finished.slice(MAX_FINISHED_TASKS)) this.store().delete(task.id);
    writeJsonAtomic(TASKS_FILE, [...this.store().values()]);
  }

  private finish(task: TaskRecord, status: TaskStatus, patch: Partial<TaskRecord>, unused?: number) {
    Object.assign(task, patch);
    const { charge } = task;
    unused ??= unusedClips(task, status);
    if (charge && unused) task.charge = unused < charge.clips ? { ...charge, clips: charge.clips - unused } : null;
    Object.assign(task, { status, finishedAt: Date.now() });
    if (task.webhookUrl) task.webhookStatus = 'pending';
    this.controllers.delete(task.id);
    this.pendingPayloads.delete(task.id);
    if (task.scenes) closeScenes(task.id, task.scenes);
    this.save();
    if (charge) returnClips(charge, unused);
    if (task.scenes) this.sweepInputs();
    void this.deliverWebhook(task);
    this.scheduleDrain();
  }

  /** Ảnh đầu vào của việc nhiều cảnh sống lâu bằng file kết quả, để còn làm lại được cảnh. */
  private sweepInputs() {
    sweepSceneInputs((id) => this.store().get(id)?.finishedAt);
  }

  private async deliverWebhook(task: TaskRecord) {
    if (!task.webhookUrl) return;
    const body = JSON.stringify({ event: `task.${task.status}`, task: taskView({ ...task, webhookStatus: null }) });
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': 'muse-gateway',
      'X-Muse-Event': `task.${task.status}`,
      'X-Muse-Task-Id': task.id,
    };
    if (task.webhookSecret) headers['X-Muse-Signature'] = signWebhook(body, task.webhookSecret);
    for (const delay of WEBHOOK_RETRY_DELAYS_MS) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      try {
        await assertDialableUrl(task.webhookUrl, task.webhookAllowPrivate);
        const res = await fetch(task.webhookUrl, {
          method: 'POST',
          headers,
          body,
          redirect: 'error',
          signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
        });
        if (res.ok) {
          task.webhookStatus = 'delivered';
          this.save();
          return;
        }
        console.warn(`[Tasks] webhook ${task.id} answered HTTP ${res.status}`);
      } catch (error: any) {
        console.warn(`[Tasks] webhook ${task.id} failed:`, error?.message);
      }
    }
    task.webhookStatus = 'failed';
    this.save();
  }

  private async run(task: TaskRecord, payload: PendingPayload) {
    const { input, images, ua } = payload;
    const controller = new AbortController();
    this.controllers.set(task.id, controller);
    task.status = 'running';
    task.startedAt = Date.now();
    this.save();
    if (task.scenes && task.scenePlan) return this.runSceneTask(task, task.scenes, task.scenePlan, controller, ua);
    try {
      const attemptIdem = task.retryCount ? `${task.id}:r${task.retryCount}` : task.id;
      const result = await musePool.chat({
        prompt: task.prompt,
        images,
        signal: controller.signal,
        model: task.model,
        kind: task.kind,
        durationSec: task.durationSec,
        imageCount: input!.count,
        ua,
        keyName: task.owner,
        endpoint: '/v1/tasks',
        newChat: task.newChat,
        thread: task.thread,
        pinAccount: task.account,
        idem: attemptIdem,
      });
      if (task.status !== 'running') return; // cancelled while waiting
      const kind = task.kind ?? baseKind(task.model);
      const hasMedia = (result.mediaInfo?.length ?? result.media.length) > 0;
      if (kind !== 'chat' && !hasMedia) {
        task.text = result.text;
        task.threadUrl = result.threadUrl ?? null;
        task.accountId = result.accountId ?? null;
        throw new Error(noMediaMessage(result));
      }
      this.complete(task, result);
    } catch (error: any) {
      if (task.status !== 'running') return;
      const errMsg = String(error?.message || 'Generation failed.');
      // Kết quả vẫn nằm trong cuộc chat của Muse: báo chỗ để lấy, không tạo lại.
      if (isMediaFetchError(error)) {
        this.finish(task, 'failed', {
          error: errMsg,
          errorCode: error.code,
          threadUrl: error.threadUrl,
          accountId: error.accountId,
        });
        return;
      }
      const retries = task.retryCount ?? 0;
      if (retries < MAX_TASK_RETRIES && isRetryableTaskError(errMsg) && !task.account) {
        task.retryCount = retries + 1;
        task.status = 'queued';
        task.startedAt = null;
        this.controllers.delete(task.id);
        this.save();
        console.warn(`[Tasks] ${task.id} transient error (${errMsg.slice(0, 120)}) — auto-retry #${task.retryCount} in ${RETRY_DELAY_MS}ms`);
        this.scheduleDrain(RETRY_DELAY_MS);
        return;
      }
      this.finish(task, 'failed', { error: errMsg });
    }
  }

  /** Tạo từng cảnh rồi ghép, trọn trong một chỗ của hàng đợi. */
  private async runSceneTask(task: TaskRecord, scenes: SceneRecord[], plan: ScenePlan, controller: AbortController, ua: string | null) {
    try {
      const outcome = await runScenes({
        taskId: task.id,
        scenes,
        plan,
        signal: controller.signal,
        mayRetry: !task.account,
        save: () => {
          if (task.status === 'running') this.save();
        },
        generate: ({ prompt, images, durationSec, idem }) =>
          musePool.chat({
            prompt,
            images,
            durationSec,
            idem,
            ua,
            signal: controller.signal,
            model: task.model,
            kind: task.kind,
            keyName: task.owner,
            endpoint: '/v1/tasks',
            newChat: true,
            pinAccount: task.account,
          }),
      });
      if (task.status !== 'running') return;
      this.finish(task, 'succeeded', {
        media: [{ url: withOrigin(outcome.url, task.origin), kind: 'video', duration_sec: outcome.durationSec }],
        partial: outcome.partial,
        accountId: outcome.accountId,
      });
    } catch (error: any) {
      if (task.status !== 'running') return; // đã hủy
      const message = String(error?.message || 'Generation failed.');
      this.finish(task, 'failed', {
        error: message,
        errorCode: error instanceof SceneError ? error.code : 'internal',
        threadUrl: error?.threadUrl ?? null,
      });
    }
  }

  private complete(task: TaskRecord, result: ChatResult) {
    const media: MediaInfo[] = (
      result.mediaInfo ??
      result.media.map((url) => ({ url, kind: mediaKindOf(url), duration_sec: null }))
    ).map((item) => ({ ...item, url: withOrigin(item.url, task.origin) }));
    const shared = {
      text: result.text,
      threadUrl: result.threadUrl ?? null,
      accountId: result.accountId ?? null,
    };
    if ((task.kind ?? baseKind(task.model)) !== 'chat' && media.length === 0) {
      this.finish(task, 'failed', { ...shared, error: `Muse returned no media: ${result.text.slice(0, 300)}` });
      return;
    }
    this.finish(task, 'succeeded', { ...shared, media, partial: !!result.partial });
  }

  /** Starts a record for a media generation made through chat completions —
   *  the caller holds the request, so it can't be cancelled or webhooked.
   *  Video tính lượt của key và ném `DailyLimitError` khi hết; gọi lại cùng
   *  `idem` thì pool trả kết quả cũ nên không tính thêm. */
  trackChat(input: {
    model: string;
    kind: ModelKind;
    prompt: string;
    durationSec: number | null;
    owner: string;
    origin: string;
    keyId?: string | null;
    idem?: string | null;
  }): string {
    const paid = !!input.idem && [...this.store().values()].some(
      (t) =>
        t.chatIdem === input.idem && t.keyId === input.keyId && !!t.charge &&
        Date.now() - (t.finishedAt ?? Date.now()) < musePool.IDEM_TTL_MS,
    );
    const charge = input.kind === 'video' && !paid ? takeClips(input.keyId, 1) : null;
    const task: TaskRecord = {
      id: `task_${crypto.randomBytes(12).toString('hex')}`,
      source: 'chat',
      status: 'running',
      model: input.model,
      kind: input.kind,
      prompt: input.prompt,
      durationSec: input.durationSec,
      newChat: false,
      thread: null,
      account: null,
      createdAt: Date.now(),
      startedAt: Date.now(),
      finishedAt: null,
      text: null,
      media: [],
      partial: false,
      threadUrl: null,
      accountId: null,
      error: null,
      owner: input.owner,
      origin: input.origin,
      idempotencyKey: null,
      webhookUrl: null,
      webhookSecret: null,
      webhookAllowPrivate: false,
      webhookStatus: null,
      keyId: input.keyId ?? null,
      charge,
      chatIdem: input.idem ?? null,
    };
    this.store().set(task.id, task);
    this.save();
    return task.id;
  }

  completeChat(id: string, result: ChatResult) {
    const task = this.store().get(id);
    if (task && !isFinished(task)) this.complete(task, result);
  }

  /** `left`: bên gọi bỏ đi giữa chừng. Muse vẫn dựng tiếp nên không trả lượt. */
  failChat(id: string, error: string, left = false) {
    const task = this.store().get(id);
    if (task && !isFinished(task)) this.finish(task, 'failed', { error }, left ? 0 : undefined);
  }

  find(id: string, owner: string): TaskRecord | null {
    const task = this.store().get(id);
    return task && (owner === 'open' || task.owner === owner) ? task : null;
  }

  /** Batch lookup for `GET /v1/tasks?ids=a,b,c` (up to 200 ids). */
  findMany(ids: string[], owner: string): TaskRecord[] {
    const out: TaskRecord[] = [];
    const seen = new Set<string>();
    for (const raw of ids.slice(0, 200)) {
      const id = raw.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const task = this.find(id, owner);
      if (task) out.push(task);
    }
    return out;
  }

  /** Count active (queued/running) tasks and estimate seconds for a new video. */
  queueStats(readyAccounts: number): { activeTasks: number; videoEtaSeconds: number } {
    const all = [...this.store().values()];
    const active = all.filter((t) => !isFinished(t));
    // Recent succeeded video render time average (last 20), fallback 120s.
    const recentVideos = all
      .filter((t) => t.status === 'succeeded' && (t.kind ?? baseKind(t.model)) === 'video' && !t.scenes && t.startedAt && t.finishedAt)
      .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))
      .slice(0, 20);
    const avgVideoSec = recentVideos.length
      ? Math.round(
          recentVideos.reduce((sum, t) => sum + Math.max(15, ((t.finishedAt! - t.startedAt!) / 1000)), 0) /
            recentVideos.length,
        )
      : 120;
    const capacity = Math.max(1, readyAccounts);
    const waves = Math.floor(active.reduce((sum, t) => sum + scenesLeft(t), 0) / capacity) + 1;
    return {
      activeTasks: active.length,
      videoEtaSeconds: avgVideoSec * waves,
    };
  }

  /** Resolve `source_task` for a new request: the earlier task must belong
   *  to this caller, have finished well, and have reached a Muse thread.
   *  Throws a message fit for a 400. */
  sourceRefs(id: string, owner: string, index: number | null): SourceRefs {
    const source = this.find(id, owner);
    if (!source) throw new Error(`No task "${id}" for this API key.`);
    if (source.status !== 'succeeded') throw new Error(`Task "${id}" is ${source.status}; only a succeeded task can be edited.`);
    if (!source.threadUrl || !source.accountId) {
      throw new Error(`Task "${id}" has no Muse conversation to continue.`);
    }
    const outputs = source.media.filter((m) => m.kind === 'image');
    if (index !== null && index >= outputs.length) {
      throw new Error(`Task "${id}" made ${outputs.length} image(s); \`source_index\` ${index} is out of range.`);
    }
    const images: string[] = [];
    for (const out of index === null ? outputs : [outputs[index]]) {
      const file = localMediaFile(out.url);
      const mime = file ? IMAGE_MIME[path.extname(file).toLowerCase()] : undefined;
      if (!file || !mime || !fs.existsSync(file)) {
        throw new Error(`The image from task "${id}" is no longer stored on the gateway (generated files expire); send it in \`images\` instead.`);
      }
      images.push(`data:${mime};base64,${fs.readFileSync(file).toString('base64')}`);
    }
    return { model: source.model, thread: source.threadUrl, account: source.accountId, images };
  }

  findByIdempotencyKey(key: string, owner: string): TaskRecord | null {
    for (const task of this.store().values()) {
      if (task.idempotencyKey === key && task.owner === owner) return task;
    }
    return null;
  }

  /** Nạp hồ sơ và chạy tiếp việc dở ngay khi gateway khởi động. */
  start(): void {
    this.store();
    this.sweepInputs();
  }

  /** Dashboard view: every key's tasks, with the prompt and key name the
   *  public API leaves out. Local-only — /api/* is closed to tunnel traffic. */
  dashboardList(limit: number) {
    return this.list('open', limit).map((task) => ({
      ...taskView(task),
      prompt: task.prompt,
      key_name: task.owner,
      /** Why "Retry" is unavailable for this task; null when it works. */
      retry_blocker: isFinished(task) ? this.retryBlocker(task) : null,
    }));
  }

  list(owner: string, limit: number): TaskRecord[] {
    return [...this.store().values()]
      .filter((task) => owner === 'open' || task.owner === owner)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  }

  /** Giữ lượt trước rồi mới tạo việc; tạo không thành thì trả lại. */
  private charged(keyId: string | null | undefined, clips: number, make: (charge: ClipCharge | null) => TaskRecord): TaskRecord {
    const charge = takeClips(keyId, clips);
    try {
      return make(charge);
    } catch (error) {
      if (charge) returnClips(charge, charge.clips);
      throw error;
    }
  }

  /** Ném `DailyLimitError` khi key hết lượt trong ngày. */
  create(input: TaskInput, images: string[], context: TaskContext): TaskRecord {
    const clips = musePool.kindOf(input.model) === 'video' ? input.scenes?.length ?? 1 : 0;
    return this.charged(context.keyId, clips, (charge) => this.newTask(input, images, context, charge));
  }

  private newTask(input: TaskInput, images: string[], context: TaskContext, charge: ClipCharge | null): TaskRecord {
    const id = `task_${crypto.randomBytes(12).toString('hex')}`;
    const scenes = input.scenes && newScenes(input.scenes);
    const task: TaskRecord = {
      id,
      source: context.source ?? 'api',
      status: 'queued',
      model: input.model,
      kind: musePool.kindOf(input.model),
      prompt: scenes ? sceneSummary(input.prompt, scenes) : buildTaskPrompt(input, musePool.kindOf(input.model)),
      durationSec: input.durationSec,
      newChat: input.newChat,
      thread: input.thread,
      account: input.account,
      createdAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      text: null,
      media: [],
      partial: false,
      threadUrl: null,
      accountId: null,
      error: null,
      owner: context.owner,
      origin: context.origin,
      idempotencyKey: input.idempotencyKey,
      webhookUrl: input.webhookUrl,
      webhookSecret: input.webhookSecret,
      webhookAllowPrivate: context.allowPrivate,
      webhookStatus: null,
      request: {
        model: input.model,
        prompt: input.prompt,
        ratio: input.ratio,
        durationSec: input.durationSec,
        count: input.count,
        voice: input.voice,
        language: input.language,
        speed: input.speed,
        imageCount: images.length,
        sourceTask: input.sourceTask,
      },
      requestHash: input.requestHash ?? null,
      keyId: context.keyId ?? null,
      charge,
      ...(scenes
        ? {
            scenes,
            scenePlan: {
              common: input.prompt,
              ratio: input.ratio,
              backgroundMusic: input.backgroundMusic === true,
              images: saveSceneImages(id, images, input.imageNames ?? []),
              format: null,
              resumes: 0,
            },
          }
        : {}),
    };
    return this.enqueue(task, scenes ? { input: null, images: [], ua: context.ua } : { input, images, ua: context.ua });
  }

  private enqueue(task: TaskRecord, payload: PendingPayload): TaskRecord {
    this.store().set(task.id, task);
    this.pendingPayloads.set(task.id, payload);
    this.save();
    this.scheduleDrain();
    return task;
  }

  /** Các cảnh sẽ phải tạo lại nếu sửa cảnh `index` của việc `id`. Ném câu lỗi
   *  hợp với mã 400 khi không sửa được. `index` null = chỉ làm nốt phần dở. */
  redoPlan(id: string, owner: string, index: number | null): { source: TaskRecord; redo: number[]; keep: number[] } {
    const source = this.find(id, owner);
    if (!source) throw new Error(`Không có việc "${id}" với API key này.`);
    if (!source.scenes || !source.scenePlan) throw new Error(`Việc "${id}" không phải video nhiều cảnh nên không có cảnh để làm lại.`);
    if (!isFinished(source)) throw new Error(`Việc "${id}" chưa xong (${source.status}); đợi xong hoặc hủy rồi mới làm lại cảnh.`);
    if (index !== null && index >= source.scenes.length) {
      throw new Error(`Việc "${id}" có ${source.scenes.length} cảnh; \`redo_scene.index\` phải từ 0 đến ${source.scenes.length - 1}.`);
    }
    if (!hasSceneImages(source.id, source.scenePlan)) {
      throw new Error(`Ảnh đầu vào của việc "${id}" đã quá hạn giữ và bị dọn; hãy gửi lại thành việc mới.`);
    }
    const redo = redoList(source.scenes, index);
    return { source, redo, keep: source.scenes.map((_, i) => i).filter((i) => !redo.includes(i)) };
  }

  /** Việc mới dùng lại các cảnh còn tốt của việc gốc; việc gốc không đổi.
   *  Chỉ tính lượt cho các cảnh phải làm lại. */
  createRedo(
    input: Pick<RedoInput, 'sourceTask' | 'prompt' | 'durationSec' | 'idempotencyKey' | 'webhookUrl' | 'webhookSecret'> & {
      index: number | null;
      requestHash?: string | null;
    },
    context: TaskContext,
    /** Bỏ hết cảnh cũ, làm lại từ đầu. */
    all = false,
  ): TaskRecord {
    const { source, redo: needed } = this.redoPlan(input.sourceTask, context.owner, input.index);
    const redo = all ? source.scenes!.map((_, i) => i) : needed;
    return this.charged(context.keyId, redo.length, (charge) => this.newRedo(input, context, source, redo, charge));
  }

  private newRedo(
    input: Parameters<TaskService['createRedo']>[0],
    context: TaskContext,
    source: TaskRecord,
    redo: number[],
    charge: ClipCharge | null,
  ): TaskRecord {
    const plan = source.scenePlan!;
    const id = `task_${crypto.randomBytes(12).toString('hex')}`;
    copySceneImages(source.id, id, plan.images);
    const scenes = scenesForRedo(
      source.scenes!,
      redo,
      input.index === null ? null : { index: input.index, prompt: input.prompt, durationSec: input.durationSec },
    );
    holdSceneFiles(id, scenes);
    const durationSec = scenes.reduce((sum, scene) => sum + scene.durationSec, 0);
    return this.enqueue(
      {
        id,
        source: context.source ?? 'api',
        status: 'queued',
        model: source.model,
        kind: source.kind,
        prompt: sceneSummary(plan.common, scenes),
        durationSec,
        newChat: true,
        thread: null,
        account: source.account,
        createdAt: Date.now(),
        startedAt: null,
        finishedAt: null,
        text: null,
        media: [],
        partial: false,
        threadUrl: null,
        accountId: null,
        error: null,
        owner: context.owner,
        origin: context.origin,
        idempotencyKey: input.idempotencyKey,
        webhookUrl: input.webhookUrl,
        webhookSecret: input.webhookSecret,
        webhookAllowPrivate: context.allowPrivate,
        webhookStatus: null,
        request: { ...source.request!, durationSec, sourceTask: source.id },
        requestHash: input.requestHash ?? null,
        keyId: context.keyId ?? null,
        charge,
        scenes,
        // Giữ nguyên khung hình đích để cảnh cũ và cảnh mới ghép khớp nhau.
        scenePlan: { ...plan, resumes: 0, format: scenes.length === redo.length ? null : plan.format },
      },
      { input: null, images: [], ua: context.ua },
    );
  }

  /** Per-key task summary for the Endpoint / API Keys dashboard. */
  statsByOwner(): Record<string, { total: number; succeeded: number; failed: number; running: number; queued: number }> {
    const out: Record<string, { total: number; succeeded: number; failed: number; running: number; queued: number }> = {};
    for (const t of this.store().values()) {
      const bucket = (out[t.owner] ??= { total: 0, succeeded: 0, failed: 0, running: 0, queued: 0 });
      bucket.total++;
      if (t.status === 'succeeded') bucket.succeeded++;
      else if (t.status === 'failed') bucket.failed++;
      else if (t.status === 'running') bucket.running++;
      else if (t.status === 'queued') bucket.queued++;
    }
    return out;
  }

  /** Why a task can't be rerun from the dashboard, or null when it can. */
  retryBlocker(task: TaskRecord): string | null {
    if (!isFinished(task)) return 'Task is still running.';
    if (task.source === 'chat' || !task.request) return 'Retry this from the app that sent it.';
    if (task.scenes && task.scenePlan) {
      return hasSceneImages(task.id, task.scenePlan) ? null : 'Ảnh đầu vào đã quá hạn giữ — gửi lại từ ứng dụng đã gửi.';
    }
    if (task.request.imageCount > 0) return 'It used reference images, which the gateway does not keep — resend it from the app that sent it.';
    if (task.thread || task.account || !task.newChat) {
      return 'It continued an earlier Muse conversation; rerun in a new chat it would lose that context — resend it from the app that sent it.';
    }
    return null;
  }

  /** Same request again as a new task, owned by the same key. No webhook:
   *  a manual rerun shouldn't notify the original caller's endpoint. */
  retry(task: TaskRecord, context: { origin: string; ua: string | null }): TaskRecord {
    const blocker = this.retryBlocker(task);
    if (blocker || !task.request) throw new Error(blocker ?? 'Cannot retry this task.');
    // Việc tạo trước khi có `keyId` thì chỉ còn tên key để dò.
    const keyId = task.keyId !== undefined ? task.keyId : apiKeyService.list().find((k) => k.name === task.owner)?.id;
    if (task.scenes) {
      // Hỏng giữa chừng thì làm nốt phần dở; đã xong thì làm lại cả video.
      return this.createRedo(
        { sourceTask: task.id, index: null, prompt: null, durationSec: null, idempotencyKey: null, webhookUrl: null, webhookSecret: null },
        { owner: task.owner, keyId, origin: context.origin, ua: context.ua, allowPrivate: task.webhookAllowPrivate },
        task.status === 'succeeded',
      );
    }
    const { model, prompt, ratio, durationSec, count = 1, voice = null, language = null, speed = null } = task.request;
    return this.create(
      {
        model,
        prompt,
        images: [],
        durationSec,
        ratio,
        count,
        voice,
        language,
        speed,
        newChat: true,
        thread: null,
        account: null,
        sourceTask: null,
        sourceIndex: null,
        idempotencyKey: null,
        webhookUrl: null,
        webhookSecret: null,
      },
      [],
      {
        owner: task.owner,
        keyId,
        origin: context.origin,
        ua: context.ua,
        allowPrivate: task.webhookAllowPrivate,
        source: task.source === 'mcp' || task.source === 'bot' ? task.source : 'api',
      },
    );
  }

  /** Delete finished tasks and the files they produced. Running ones stay —
   *  they'd come back the moment Muse answers. Returns what went away. */
  remove(ids: string[]): { removed: number; bytes: number } {
    let removed = 0;
    let bytes = 0;
    for (const id of ids) {
      const task = this.store().get(id);
      if (!task || !isFinished(task)) continue;
      for (const media of task.media) bytes += deleteLocalMedia(media.url);
      for (const scene of task.scenes ?? []) if (scene.file) bytes += deleteLocalMedia(`/api/media/${scene.file}`);
      this.store().delete(id);
      removed++;
    }
    if (removed) {
      this.save();
      this.sweepInputs();
    }
    return { removed, bytes };
  }

  /** Result files of these tasks that are still on disk, named for a zip:
   *  "03-video-task_ab12.mp4". Order follows `ids`. */
  mediaFiles(ids: string[]): { name: string; path: string; size: number }[] {
    const out: { name: string; path: string; size: number }[] = [];
    ids.forEach((id, index) => {
      const task = this.store().get(id);
      if (!task) return;
      const files = task.media.length ? task.media : [];
      files.forEach((media, part) => {
        const local = localMediaPath(media.url);
        if (!local) return;
        let size = 0;
        try {
          size = fs.statSync(local.file).size;
        } catch {
          return;
        }
        const kind = media.kind ?? task.kind ?? 'file';
        const ext = path.extname(local.name) || '';
        const n = String(index + 1).padStart(String(ids.length).length, '0');
        out.push({ name: `${n}-${kind}-${task.id}${files.length > 1 ? `-${part + 1}` : ''}${ext}`, path: local.file, size });
      });
    });
    return out;
  }

  /** Ids for a bulk clean-up: 'failed' = failed or cancelled, 'finished' =
   *  everything that is no longer running. */
  idsWhere(scope: 'failed' | 'finished'): string[] {
    return [...this.store().values()]
      .filter((t) => (scope === 'failed' ? t.status === 'failed' || t.status === 'cancelled' : isFinished(t)))
      .map((t) => t.id);
  }

  /** Stops collecting the result. A render already inside Muse keeps going
   *  there — only the gateway's wait can be cancelled. */
  cancel(task: TaskRecord): TaskRecord {
    if (isFinished(task) || task.source === 'chat') return task;
    const controller = this.controllers.get(task.id);
    this.finish(task, 'cancelled', {});
    controller?.abort();
    return task;
  }
}

/** Dòng lời nhắc hiện trên dashboard cho việc nhiều cảnh. */
const sceneSummary = (common: string, scenes: { prompt: string; durationSec: number }[]) =>
  [
    `[${scenes.length} cảnh] ${common}`.trim(),
    ...scenes.map((scene, i) => `${i + 1}. (${scene.durationSec}s) ${scene.prompt}`),
  ].join('\n');

const globalForTasks = globalThis as unknown as { museTasks?: TaskService };
export const taskService = globalForTasks.museTasks ?? new TaskService();
globalForTasks.museTasks = taskService;

/** File on disk behind a /api/media/<name> URL this gateway issued, or
 *  null for anything else (remote URLs, odd names). */
function localMediaPath(url: string): { file: string; name: string } | null {
  try {
    const match = new URL(url, 'http://local').pathname.match(/^\/api\/media\/([^/]+)$/);
    if (!match) return null;
    const name = decodeURIComponent(match[1]);
    if (!name || name.includes('..') || name.includes('/') || name.includes('\\')) return null;
    return { file: path.join(MEDIA_DIR, name), name };
  } catch {
    return null;
  }
}

/** Remove a result this gateway stored. Returns the bytes freed. */
function deleteLocalMedia(url: string): number {
  const local = localMediaPath(url);
  if (!local) return 0;
  try {
    const size = fs.statSync(local.file).size;
    fs.unlinkSync(local.file);
    return size;
  } catch {
    return 0;
  }
}
