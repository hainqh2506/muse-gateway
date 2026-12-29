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
/** Giới hạn của `scenes`. Một lượt Muse dựng ổn nhất trong khoảng 4–10 giây. */
export const MAX_SCENES = 8;
export const MIN_SCENE_SEC = 4;
export const MAX_SCENE_SEC = 15;
const MAX_SCENE_TASK_IMAGES = 24;
const RATIOS = new Set(['9:16', '16:9', '1:1', '4:3', '3:4']);

export interface NamedImageRef {
  url: string;
  name: string;
}

export type SceneTransition = 'continue' | 'cut';

/** Một cảnh của `scenes`; ảnh là vị trí trong `TaskInput.images`. */
export interface SceneInput {
  prompt: string;
  durationSec: number;
  transition: SceneTransition;
  /** Ảnh tham chiếu dùng ở cảnh này. */
  images: number[];
  /** Ảnh làm khung đầu của cảnh này. */
  firstFrame: number | null;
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
  /** Có `scenes`: tạo từng cảnh rồi ghép; `prompt` là phần chung mọi cảnh. */
  scenes?: SceneInput[];
  /** false = dặn Muse không chèn nhạc nền vào từng cảnh. */
  backgroundMusic?: boolean;
  /** Dấu vân tay nội dung request, để biết Idempotency-Key bị dùng lại sai. */
  requestHash?: string | null;
}

export type TaskInputResult = { ok: true; input: TaskInput } | { ok: false; message: string };

const optionalString = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

export function parseTaskInput(body: any): TaskInputResult {
  if (!body || typeof body !== 'object') return { ok: false, message: 'Body must be a JSON object.' };
  const hasScenes = body.scenes !== undefined && body.scenes !== null;
  const prompt = optionalString(body.prompt) ?? (hasScenes ? '' : null);
  if (prompt === null) return { ok: false, message: '`prompt` is required.' };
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

  const ownImages = images.length;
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
  let scenes: SceneInput[] | undefined;
  if (hasScenes) {
    const parsed = parseScenes(body, images, imageNames, ownImages);
    if (parsed.ok === false) return parsed;
    scenes = parsed.scenes;
  }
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
      durationSec: scenes
        ? scenes.reduce((sum, scene) => sum + scene.durationSec, 0)
        : duration === null ? null : Math.round(duration),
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
      ...(scenes ? { scenes, backgroundMusic: body.background_music === true } : {}),
    },
  };
}

type ScenesResult = { ok: true; scenes: SceneInput[] } | { ok: false; message: string };

const badScene = (message: string): { ok: false; message: string } => ({ ok: false, message });

const sceneSeconds = (value: unknown, where: string): { ok: true; seconds: number } | { ok: false; message: string } => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return badScene(`\`${where}\` là bắt buộc: số giây từ ${MIN_SCENE_SEC} đến ${MAX_SCENE_SEC}.`);
  }
  if (value < MIN_SCENE_SEC) {
    return badScene(`\`${where}\` là ${value} giây, ngắn hơn mức tối thiểu ${MIN_SCENE_SEC} giây. Hãy gộp cảnh này vào cảnh bên cạnh và tả cả hai trong một \`prompt\`.`);
  }
  if (value > MAX_SCENE_SEC) {
    return badScene(`\`${where}\` là ${value} giây, dài hơn mức tối đa ${MAX_SCENE_SEC} giây. Hãy tách thành nhiều cảnh (tốt nhất 4–10 giây mỗi cảnh).`);
  }
  return { ok: true, seconds: Math.round(value) };
};

/** Đọc `scenes`; ảnh riêng của từng cảnh được nối thêm vào `images`. */
function parseScenes(body: any, images: string[], imageNames: string[], ownImages: number): ScenesResult {
  if (!Array.isArray(body.scenes) || body.scenes.length < 1 || body.scenes.length > MAX_SCENES) {
    return badScene(`\`scenes\` phải là mảng 1–${MAX_SCENES} cảnh.`);
  }
  for (const field of ['source_task', 'thread'] as const) {
    if (optionalString(body[field])) return badScene(`\`${field}\` không dùng chung với \`scenes\`.`);
  }
  if (body.new_chat === false) return badScene('`new_chat: false` không dùng chung với `scenes`: mỗi cảnh luôn mở cuộc chat mới.');
  if ((body.duration ?? body.duration_sec ?? null) !== null) {
    return badScene('Có `scenes` thì đặt `duration` ở từng cảnh, không đặt ở ngoài.');
  }
  if ((body.count ?? body.n ?? 1) !== 1) return badScene('`count` không dùng chung với `scenes`.');
  if (body.background_music !== undefined && typeof body.background_music !== 'boolean') {
    return badScene('`background_music` phải là true hoặc false.');
  }
  if (body.first_frame === true && ownImages === 0) {
    return badScene('`first_frame: true` cần ảnh trong `image_url` hoặc `images`; `reference_images` chỉ là ảnh nhân vật.');
  }
  // Ảnh ở ngoài: `image_url`/`images` chỉ cho cảnh 1, `reference_images` cho mọi cảnh.
  const references = images.map((_, i) => i).slice(ownImages);
  const byName = new Map(references.filter((i) => imageNames[i]).map((i) => [imageNames[i].toLowerCase(), i]));
  const scenes: SceneInput[] = [];
  for (const [i, raw] of body.scenes.entries()) {
    const at = `scenes[${i}]`;
    if (!raw || typeof raw !== 'object') return badScene(`\`${at}\` phải là một đối tượng \`{ prompt, duration }\`.`);
    const prompt = optionalString(raw.prompt);
    if (!prompt) return badScene(`\`${at}.prompt\` là bắt buộc.`);
    if (prompt.length > MAX_PROMPT_CHARS) return badScene(`\`${at}.prompt\` dài tối đa ${MAX_PROMPT_CHARS} ký tự.`);
    const length = sceneSeconds(raw.duration ?? raw.duration_sec, `${at}.duration`);
    if (length.ok === false) return length;
    if (raw.transition !== undefined && raw.transition !== null && raw.transition !== 'continue' && raw.transition !== 'cut') {
      return badScene(`\`${at}.transition\` phải là "continue" hoặc "cut".`);
    }
    // Cảnh 1 không nối vào đâu cả, nên luôn là đầu một mạch mới.
    const transition: SceneTransition = i === 0 ? 'cut' : raw.transition ?? 'continue';

    let used = references;
    if (raw.reference_names !== undefined && raw.reference_names !== null) {
      if (!Array.isArray(raw.reference_names)) return badScene(`\`${at}.reference_names\` phải là mảng tên trong \`reference_images\`.`);
      const picked: number[] = [];
      for (const name of raw.reference_names) {
        const index = typeof name === 'string' ? byName.get(name.trim().replace(/^@/, '').toLowerCase()) : undefined;
        if (index === undefined) return badScene(`\`${at}.reference_names\`: không có ảnh tên "${name}" trong \`reference_images\`.`);
        if (!picked.includes(index)) picked.push(index);
      }
      if (picked.length) used = picked;
    }
    let attached = [...used];
    let firstFrame: number | null = null;
    if (i === 0) {
      attached = [...images.keys()].slice(0, ownImages).concat(attached);
      if (body.first_frame === true) firstFrame = attached.shift()!;
    }
    const own = raw.image_url === undefined || raw.image_url === null ? null : optionalString(raw.image_url);
    if (raw.image_url && !own) return badScene(`\`${at}.image_url\` phải là một URL hoặc data: URL.`);
    if (raw.first_frame === true) {
      if (!own) return badScene(`\`${at}.first_frame\` cần \`${at}.image_url\`.`);
      if (transition === 'continue') {
        return badScene(`\`${at}\` là cảnh "continue" nên khung đầu luôn là khung cuối của cảnh trước; không nhận khung đầu riêng. Bỏ \`first_frame\`, hoặc đặt \`transition: "cut"\`.`);
      }
      if (firstFrame !== null) return badScene('Cảnh 1 có hai khung đầu: bỏ `first_frame` ở ngoài hoặc ở `scenes[0]`.');
    }
    if (own) {
      const index = images.push(own) - 1;
      imageNames.push('');
      if (raw.first_frame === true) firstFrame = index;
      else attached.push(index);
    }
    // Chừa một chỗ cho ảnh cầu nối.
    if (attached.length + 1 > MAX_TASK_IMAGES) return badScene(`\`${at}\` dùng quá ${MAX_TASK_IMAGES - 1} ảnh.`);
    scenes.push({ prompt, durationSec: length.seconds, transition, images: attached, firstFrame });
  }
  if (images.length > MAX_SCENE_TASK_IMAGES) return badScene(`Tổng số ảnh của \`scenes\` tối đa ${MAX_SCENE_TASK_IMAGES}.`);
  return { ok: true, scenes };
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
    roles,
  }: Pick<TaskInput, 'prompt' | 'durationSec' | 'ratio'> &
    Partial<Pick<TaskInput, 'count' | 'voice' | 'language' | 'speed' | 'imageNames' | 'firstFrame' | 'images'>> & {
      /** Vai trò từng ảnh đính kèm, theo thứ tự; dùng khi có cả khung đầu lẫn ảnh nhân vật. */
      roles?: ImageRole[];
    },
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
  const roleNote = roles?.length ? describeRoles(roles, imageNames) : null;
  const imageNotes = roleNote ?? namedNotes;
  const firstFrameNote =
    !roleNote && firstFrame && (images?.length ?? 0) === 1
      ? ' Sử dụng ảnh đính kèm làm khung hình đầu tiên của video.'
      : '';
  if (!durationSec && !ratio && !firstFrameNote && !imageNotes) return prompt;
  const length = durationSec ? ` ${durationSec} giây` : '';
  const stitch =
    durationSec && durationSec > SEGMENT_SEC
      ? ` Video gồm các đoạn ~10 giây tạo nối tiếp liền mạch, ghép lại thành MỘT video duy nhất dài đủ ${durationSec} giây — không được trả về chỉ 10 giây.`
      : '';
  return `Tạo video${length}${shape}: ${prompt}${firstFrameNote}${imageNotes}${stitch}`;
}

export type ImageRole = 'first_frame' | 'reference';

/** Nói rõ ảnh nào là khung đầu, ảnh nào chỉ để giữ ngoại hình. */
function describeRoles(roles: ImageRole[], names: string[] = []): string {
  const label = (i: number) => `ảnh ${i + 1}${names[i] ? ` (@${names[i]})` : ''}`;
  const pick = (role: ImageRole) => roles.flatMap((r, i) => (r === role ? [label(i)] : []));
  const [first] = pick('first_frame');
  const references = pick('reference');
  const notes: string[] = [];
  if (first) {
    notes.push(
      `Trong các ảnh đính kèm, ${first} là KHUNG HÌNH ĐẦU TIÊN: video phải bắt đầu đúng từ ảnh đó (giữ nguyên bố cục, góc máy, ánh sáng, màu sắc) rồi chuyển động tiếp ngay, không đứng hình, không cắt sang góc khác.`,
    );
  }
  if (references.length) {
    notes.push(`Ảnh tham chiếu nhân vật/đồ vật: ${references.join(', ')} — chỉ để giữ đúng ngoại hình, không dùng làm khung hình.`);
  }
  return ` ${notes.join(' ')}`;
}

/** Lời nhắc cho một cảnh: phần chung + phần riêng + vai trò ảnh + dặn về tiếng. */
export function buildScenePrompt(scene: {
  common: string;
  prompt: string;
  durationSec: number;
  ratio: string | null;
  roles: ImageRole[];
  names: string[];
  backgroundMusic: boolean;
}): string {
  // Thêm dấu chấm nếu thiếu, để lời dặn phía sau không dính vào câu tả cảnh.
  const text = [scene.common, scene.prompt].filter(Boolean).join('\n\n').replace(/[\p{L}\p{N})"”]$/u, '$&.');
  const sent = buildTaskPrompt(
    { prompt: text, durationSec: scene.durationSec, ratio: scene.ratio, roles: scene.roles, imageNames: scene.names },
    'video',
  );
  return scene.backgroundMusic ? sent : `${sent} Âm thanh chỉ gồm tiếng động và lời thoại của cảnh, KHÔNG có nhạc nền.`;
}

/** `source_task` + `redo_scene`: làm lại một cảnh của việc nhiều cảnh đã có. */
export interface RedoInput {
  sourceTask: string;
  index: number;
  prompt: string | null;
  durationSec: number | null;
  dryRun: boolean;
  idempotencyKey: string | null;
  webhookUrl: string | null;
  webhookSecret: string | null;
}

export const isRedoRequest = (body: any): boolean =>
  !!body && typeof body === 'object' && (body.redo_scene !== undefined || body.dry_run !== undefined);

const REDO_FIELDS = new Set(['source_task', 'redo_scene', 'dry_run', 'idempotency_key', 'webhook_url', 'webhook_secret', 'model']);

export function parseRedoInput(body: any): { ok: true; input: RedoInput } | { ok: false; message: string } {
  const redo = body.redo_scene;
  if (!redo || typeof redo !== 'object') return badScene('`dry_run` chỉ dùng cùng `source_task` và `redo_scene: { index }`.');
  const sourceTask = optionalString(body.source_task);
  if (!sourceTask) return badScene('`redo_scene` cần `source_task`: mã của việc nhiều cảnh muốn sửa.');
  const extra = Object.keys(body).filter((key) => !REDO_FIELDS.has(key));
  if (extra.length) {
    return badScene(`Với \`redo_scene\`, việc mới lấy mọi thiết lập từ việc gốc; bỏ \`${extra.join('`, `')}\`. Chỉ \`prompt\` và \`duration\` trong \`redo_scene\` là đổi được.`);
  }
  if (!Number.isInteger(redo.index) || redo.index < 0 || redo.index >= MAX_SCENES) {
    return badScene('`redo_scene.index` phải là số thứ tự cảnh, đếm từ 0.');
  }
  if (redo.prompt !== undefined && redo.prompt !== null && !optionalString(redo.prompt)) {
    return badScene('`redo_scene.prompt` phải là chữ; bỏ trường này nếu muốn giữ lời nhắc cũ.');
  }
  if ((optionalString(redo.prompt)?.length ?? 0) > MAX_PROMPT_CHARS) {
    return badScene(`\`redo_scene.prompt\` dài tối đa ${MAX_PROMPT_CHARS} ký tự.`);
  }
  const duration = redo.duration ?? redo.duration_sec ?? null;
  let durationSec: number | null = null;
  if (duration !== null) {
    const length = sceneSeconds(duration, 'redo_scene.duration');
    if (length.ok === false) return length;
    durationSec = length.seconds;
  }
  return {
    ok: true,
    input: {
      sourceTask,
      index: redo.index,
      prompt: optionalString(redo.prompt),
      durationSec,
      dryRun: body.dry_run === true,
      idempotencyKey: optionalString(body.idempotency_key),
      webhookUrl: optionalString(body.webhook_url),
      webhookSecret: optionalString(body.webhook_secret),
    },
  };
}

/** Dấu vân tay nội dung request: không phụ thuộc thứ tự trường, bỏ chính khoá idempotency. */
export function requestFingerprint(body: any): string {
  const canonical = (value: any): any => {
    if (Array.isArray(value)) return value.map(canonical);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  };
  const { idempotency_key: _key, ...rest } = body ?? {};
  return crypto.createHash('sha256').update(JSON.stringify(canonical(rest))).digest('hex');
}

/** Value of X-Muse-Signature: HMAC-SHA256 of the raw request body. */
export function signWebhook(body: string, secret: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
}
