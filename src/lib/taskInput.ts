import crypto from 'node:crypto';
import type { ModelKind } from './modelKind';
import { buildSpeechPrompt, parseSpeechOptions } from './speech';

// Request contract of POST /v1/tasks. Kept free of the Muse pool so it can
// be exercised without a browser.

const MAX_PROMPT_CHARS = 20_000;
const MAX_DURATION_SEC = 60;
/** Muse makes up to this many images from one message. */
export const MAX_IMAGES_PER_REQUEST = 4;
/** Reference images one task may carry (source task's + the caller's). */
export const MAX_TASK_IMAGES = 16;
/** Placeholder model until the route copies the source task's. */
export const SOURCE_MODEL = '';
/** Muse's single-render length — longer asks must spell out the stitching. */
const SEGMENT_SEC = 10;
const RATIOS = new Set(['9:16', '16:9', '1:1', '4:3', '3:4']);

export interface NamedImageRef {
  url: string;
  name: string;
}

export interface TaskInput {
  model: string;
  prompt: string;
  images: string[];
  /** Optional named reference labels corresponding to the images array. */
  imageNames?: string[];
  /** When true (and 1 image is attached), treat that image as the first frame of the video. */
  firstFrame?: boolean;
  durationSec: number | null;
  ratio: string | null;
  /** Images to make in this one request (1–4). Image models only. */
  count: number;
  /** Voice models only: Muse voice name, locale and OpenAI-style speed. */
  voice: string | null;
  language: string | null;
  speed: number | null;
  newChat: boolean;
  thread: string | null;
  account: string | null;
  /** Edit an earlier task's result: continue its Muse thread on its account
   *  and attach its output image(s) as references. The route resolves it. */
  sourceTask: string | null;
  /** Which of the source task's images to attach (0-based); null = all. */
  sourceIndex: number | null;
  idempotencyKey: string | null;
  webhookUrl: string | null;
  webhookSecret: string | null;
}

export type TaskInputResult = { ok: true; input: TaskInput } | { ok: false; message: string };

const optionalString = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

export function parseTaskInput(body: any): TaskInputResult {
  if (!body || typeof body !== 'object') return { ok: false, message: 'Body must be a JSON object.' };
  const prompt = optionalString(body.prompt);
  if (!prompt) return { ok: false, message: '`prompt` is required.' };
  if (prompt.length > MAX_PROMPT_CHARS) {
    return { ok: false, message: `\`prompt\` is limited to ${MAX_PROMPT_CHARS} characters.` };
  }
  // Support `images` (string[]), plus MuseAPI-style `image_url` (single string)
  // and `reference_images` (string[] or { url, name? }[]).
  const images: string[] = [];
  const imageNames: string[] = [];
  const seenNames = new Set<string>();

  const singleImage = optionalString(body.image_url);
  if (singleImage) {
    images.push(singleImage);
    imageNames.push('');
  }

  if (body.images !== undefined) {
    if (!Array.isArray(body.images) || body.images.some((image: unknown) => typeof image !== 'string' || !image)) {
      return { ok: false, message: '`images` must be an array of URLs or data: URLs.' };
    }
    for (const img of body.images) {
      images.push(img);
      imageNames.push('');
    }
  }

  if (body.reference_images !== undefined) {
    if (!Array.isArray(body.reference_images)) {
      return { ok: false, message: '`reference_images` must be an array of URLs or `{ url, name }` objects.' };
    }
    for (let i = 0; i < body.reference_images.length; i++) {
      const item = body.reference_images[i];
      let url: string | null = null;
      let name = '';
      if (typeof item === 'string') {
        url = optionalString(item);
      } else if (item && typeof item === 'object') {
        url = optionalString(item.url);
        const rawName = optionalString(item.name);
        if (rawName) {
          if (!/^[a-zA-Z0-9_-]{1,30}$/.test(rawName)) {
            return {
              ok: false,
              message: `\`reference_images[${i}].name\` must be 1–30 ASCII letters, digits, _ or - (got "${rawName}").`,
            };
          }
          const key = rawName.toLowerCase();
          if (seenNames.has(key)) {
            return { ok: false, message: `Duplicate reference image name: "${rawName}".` };
          }
          seenNames.add(key);
          name = rawName;
        }
      }
      if (!url) {
        return { ok: false, message: `\`reference_images[${i}]\` must be a URL or \`{ url, name }\`.` };
      }
      images.push(url);
      imageNames.push(name);
    }
  }

  if (images.length > MAX_TASK_IMAGES) {
    return { ok: false, message: `\`images\` is limited to ${MAX_TASK_IMAGES} items.` };
  }
  const firstFrame = body.first_frame === true;
  const duration = body.duration ?? body.duration_sec ?? null;
  if (
    duration !== null &&
    (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0 || duration > MAX_DURATION_SEC)
  ) {
    return { ok: false, message: `\`duration\` must be a number of seconds from 1 to ${MAX_DURATION_SEC}.` };
  }
  const ratio = optionalString(body.ratio) ?? optionalString(body.aspect_ratio);
  if (ratio && !RATIOS.has(ratio)) {
    return { ok: false, message: `\`ratio\` must be one of ${[...RATIOS].join(', ')}.` };
  }
  const count = body.count ?? body.n ?? 1;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > MAX_IMAGES_PER_REQUEST) {
    return { ok: false, message: `\`count\` must be a whole number from 1 to ${MAX_IMAGES_PER_REQUEST}.` };
  }
  // Voice settings are checked for every model and used only by voice models;
  // their shorter text limit applies once the model's kind is known.
  const voiceFields = parseSpeechOptions(body);
  if (voiceFields.ok === false) return { ok: false, message: voiceFields.message };
  const sourceTask = optionalString(body.source_task);
  const sourceIndex = body.source_index ?? null;
  if (sourceIndex !== null && (!sourceTask || typeof sourceIndex !== 'number' || !Number.isInteger(sourceIndex) || sourceIndex < 0 || sourceIndex >= MAX_IMAGES_PER_REQUEST)) {
    return { ok: false, message: `\`source_index\` needs \`source_task\` and must be a whole number from 0 to ${MAX_IMAGES_PER_REQUEST - 1}.` };
  }
  if (sourceTask && (optionalString(body.thread) || optionalString(body.account))) {
    return { ok: false, message: '`source_task` already picks the thread and account — leave out `thread` and `account`.' };
  }
  return {
    ok: true,
    input: {
      // With source_task an absent model means "the source task's model";
      // the route fills it in once the source is found.
      model: optionalString(body.model) ?? (sourceTask ? SOURCE_MODEL : 'muse-video'),
      prompt,
      images,
      imageNames: imageNames.some(Boolean) ? imageNames : undefined,
      firstFrame,
      durationSec: duration === null ? null : Math.round(duration),
      ratio,
      count,
      voice: voiceFields.voice,
      language: voiceFields.language,
      speed: voiceFields.speed,
      newChat: sourceTask ? false : body.new_chat !== false,
      thread: optionalString(body.thread),
      account: optionalString(body.account),
      sourceTask,
      sourceIndex,
      idempotencyKey: optionalString(body.idempotency_key),
      webhookUrl: optionalString(body.webhook_url),
      webhookSecret: optionalString(body.webhook_secret),
    },
  };
}

/** Muse has no API fields for length or shape — they travel in the text. */
export function buildTaskPrompt(
  {
    prompt,
    durationSec,
    ratio,
    count = 1,
    voice = null,
    language = null,
    speed = null,
    imageNames,
    firstFrame = false,
    images,
  }: Pick<TaskInput, 'prompt' | 'durationSec' | 'ratio'> &
    Partial<Pick<TaskInput, 'count' | 'voice' | 'language' | 'speed' | 'imageNames' | 'firstFrame' | 'images'>>,
  kind: ModelKind,
): string {
  // For a voice model the prompt is the text to read aloud.
  if (kind === 'audio') return buildSpeechPrompt(prompt, { voice, language, speed });
  const namedNotes =
    imageNames && imageNames.some(Boolean)
      ? ` (Ảnh tham chiếu theo thứ tự đính kèm: ${imageNames
          .map((n, idx) => (n ? `ảnh ${idx + 1} là @${n}` : null))
          .filter(Boolean)
          .join(', ')})`
      : '';
  const shape = ratio ? ` tỷ lệ khung hình ${ratio}` : '';
  if (kind === 'image') {
    // Several images ride one message — Muse returns them together, so N
    // pictures cost one round trip instead of N.
    if (count > 1) return `Tạo ${count} ảnh khác nhau${shape}: ${prompt}${namedNotes}`;
    return ratio ? `Tạo ảnh${shape}: ${prompt}${namedNotes}` : `${prompt}${namedNotes}`;
  }
  if (kind !== 'video') return `${prompt}${namedNotes}`;
  const firstFrameNote =
    firstFrame && (images?.length ?? 0) === 1
      ? ' Sử dụng ảnh đính kèm làm khung hình đầu tiên của video.'
      : '';
  if (!durationSec && !ratio && !firstFrameNote && !namedNotes) return prompt;
  const length = durationSec ? ` ${durationSec} giây` : '';
  const stitch =
    durationSec && durationSec > SEGMENT_SEC
      ? ` Video gồm các đoạn ~10 giây tạo nối tiếp liền mạch, ghép lại thành MỘT video duy nhất dài đủ ${durationSec} giây — không được trả về chỉ 10 giây.`
      : '';
  return `Tạo video${length}${shape}: ${prompt}${firstFrameNote}${namedNotes}${stitch}`;
}

/** Value of X-Muse-Signature: HMAC-SHA256 of the raw request body. */
export function signWebhook(body: string, secret: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
}
