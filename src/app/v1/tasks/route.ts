import fs from 'node:fs';
import path from 'node:path';
import { NextRequest, NextResponse } from 'next/server';
import { apiKeyService } from '@/lib/apiKeys';
import { type ApiCaller, authorizeRequest, dailyLimitResponse } from '@/lib/apiGuard';
import { assertDialableUrl, ImageRefError, loadImageRefs } from '@/lib/imageRefs';
import { isDailyLimitError } from '@/lib/keyQuota';
import { MEDIA_DIR } from '@/lib/mediaStore';
import { musePool } from '@/lib/musePool';
import { publicOrigin } from '@/lib/requestOrigin';
import { MAX_SPEECH_TASK_CHARS, speechTextError } from '@/lib/speech';
import {
  isRedoRequest,
  MAX_TASK_IMAGES,
  parseRedoInput,
  parseTaskInput,
  requestFingerprint,
  SOURCE_MODEL,
} from '@/lib/taskInput';
import { type SourceRefs, taskService, taskView } from '@/lib/tasks';
import { ffmpegProblem } from '@/lib/videoStitch';

const LOCAL_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
};

/** Resolve references that point to this gateway's own `/api/media/*` files
 *  directly from disk (so `/v1/uploads` works seamlessly over LAN/Tailscale/Tunnel
 *  without tripping private-IP SSRF checks). */
function resolveGatewayMediaRef(ref: string, origin: string): string | null {
  try {
    const u = new URL(ref);
    const o = new URL(origin);
    if (u.origin !== o.origin) return null;
    const m = u.pathname.match(/^\/api\/media\/([^/?#]+)$/);
    if (!m) return null;
    const name = decodeURIComponent(m[1]);
    if (!name || name !== path.basename(name)) return null;
    const filePath = path.join(MEDIA_DIR, name);
    const mime = LOCAL_MIME[path.extname(name).toLowerCase()];
    if (!mime || !fs.existsSync(filePath)) {
      throw new ImageRefError(`Uploaded file "${name}" was not found or has expired.`);
    }
    return `data:${mime};base64,${fs.readFileSync(filePath).toString('base64')}`;
  } catch (err) {
    if (err instanceof ImageRefError) throw err;
    return null;
  }
}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key, Idempotency-Key',
};

const invalid = (message: string, status = 400, code = 'invalid_input') =>
  NextResponse.json(
    { error: { message, type: 'invalid_request_error', code } },
    { status, headers: corsHeaders },
  );

const modelRefused = (model: string) =>
  NextResponse.json(
    { error: { message: `This API key is not allowed to use model "${model}".`, type: 'permission_error' } },
    { status: 403, headers: corsHeaders },
  );

/** Việc đã tạo bằng cùng Idempotency-Key: cùng nội dung thì trả lại việc đó,
 *  khác nội dung thì 409. null = khoá chưa dùng. */
function replay(key: string | null, owner: string, hash: string): NextResponse | null {
  const existing = key ? taskService.findByIdempotencyKey(key, owner) : null;
  if (!existing) return null;
  // Việc tạo trước khi có dấu vân tay thì không so được: giữ cách cũ.
  if (existing.requestHash && existing.requestHash !== hash) {
    return invalid(
      `Idempotency-Key này đã dùng cho việc "${existing.id}" với nội dung khác. Gửi nội dung mới thì đổi khoá.`,
      409,
      'idempotency_conflict',
    );
  }
  return NextResponse.json(taskView(existing), { headers: corsHeaders });
}

/** `source_task` + `redo_scene`: làm lại một cảnh, hoặc (`dry_run`) chỉ hỏi
 *  trước những cảnh nào sẽ phải làm lại. */
async function redoScene(req: NextRequest, caller: ApiCaller, body: any): Promise<NextResponse> {
  const parsed = parseRedoInput(body);
  if (parsed.ok === false) return invalid(parsed.message);
  const { input } = parsed;
  input.idempotencyKey ??= req.headers.get('idempotency-key')?.trim() || null;
  const requestHash = requestFingerprint(body);
  if (!input.dryRun) {
    const earlier = replay(input.idempotencyKey, caller.keyName, requestHash);
    if (earlier) return earlier;
  }
  try {
    const { source, redo, keep } = taskService.redoPlan(input.sourceTask, caller.keyName, input.index);
    if (!apiKeyService.allowsModel(caller.apiKey, source.model)) return modelRefused(source.model);
    if (input.dryRun) {
      return NextResponse.json(
        { object: 'redo_plan', source_task: source.id, dry_run: true, redo_scenes: redo, keep_scenes: keep },
        { headers: corsHeaders },
      );
    }
    const problem = await ffmpegProblem();
    if (problem) return invalid(problem, 501, 'ffmpeg_missing');
    if (input.webhookUrl) await assertDialableUrl(input.webhookUrl, !caller.remote);
    const late = replay(input.idempotencyKey, caller.keyName, requestHash);
    if (late) return late;
    const task = taskService.createRedo(
      { ...input, requestHash },
      { owner: caller.keyName, keyId: caller.keyId, origin: publicOrigin(req), ua: req.headers.get('user-agent'), allowPrivate: !caller.remote },
    );
    return NextResponse.json(taskService.view(task), { status: 202, headers: corsHeaders });
  } catch (error: any) {
    if (isDailyLimitError(error)) return dailyLimitResponse(error, corsHeaders);
    return invalid(error?.message || 'Không làm lại được cảnh này.');
  }
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 200, headers: corsHeaders });
}

export async function POST(req: NextRequest) {
  const caller = authorizeRequest(req, corsHeaders);
  if (caller instanceof NextResponse) return caller;

  const body = await req.json().catch(() => null);
  if (isRedoRequest(body)) return redoScene(req, caller, body);
  const parsed = parseTaskInput(body);
  if (parsed.ok === false) return invalid(parsed.message);
  const { input } = parsed;
  // source_task: edit an earlier result — same thread and account, its
  // image(s) attached ahead of the caller's own references.
  let source: SourceRefs | null = null;
  if (input.sourceTask) {
    try {
      source = taskService.sourceRefs(input.sourceTask, caller.keyName, input.sourceIndex);
    } catch (error: any) {
      return invalid(error?.message || 'Invalid `source_task`.');
    }
    if (input.model === SOURCE_MODEL) input.model = source.model;
    input.thread = source.thread;
    input.account = source.account;
    if (source.images.length + input.images.length > MAX_TASK_IMAGES) {
      return invalid(`\`source_task\` adds ${source.images.length} image(s); with \`images\` the total is limited to ${MAX_TASK_IMAGES}.`);
    }
  }
  if (musePool.kindOf(input.model) === 'audio') {
    const tooLong = speechTextError(input.prompt, 'prompt', MAX_SPEECH_TASK_CHARS);
    if (tooLong) return invalid(tooLong);
  }

  if (input.scenes && musePool.kindOf(input.model) !== 'video') {
    return invalid(`\`scenes\` chỉ dùng với model tạo video; "${input.model}" không phải.`);
  }
  if (!apiKeyService.allowsModel(caller.apiKey, input.model)) return modelRefused(input.model);
  if (!input.idempotencyKey) {
    const headerKey = req.headers.get('idempotency-key')?.trim();
    if (headerKey) input.idempotencyKey = headerKey;
  }
  input.requestHash = requestFingerprint(body);
  const earlier = replay(input.idempotencyKey, caller.keyName, input.requestHash);
  if (earlier) return earlier;
  if (input.scenes) {
    const problem = await ffmpegProblem();
    if (problem) return invalid(problem, 501, 'ffmpeg_missing');
  }

  const origin = publicOrigin(req);
  let images: string[];
  try {
    if (input.webhookUrl) await assertDialableUrl(input.webhookUrl, !caller.remote);
    const resolvedInputImages: string[] = [];
    for (const ref of input.images) {
      const localData = resolveGatewayMediaRef(ref, origin);
      if (localData) {
        resolvedInputImages.push(localData);
      } else {
        const [loaded] = await loadImageRefs([ref], !caller.remote);
        resolvedInputImages.push(loaded);
      }
    }
    images = [...(source?.images ?? []), ...resolvedInputImages];
    const notImage = input.scenes ? images.findIndex((image) => !/^data:image\/[\w.+-]+;base64,/.test(image)) : -1;
    if (notImage >= 0) return invalid(`\`scenes\` chỉ nhận ảnh; tệp đính kèm thứ ${notImage + 1} không phải ảnh (hoặc data: URL không ở dạng base64).`);
  } catch (error) {
    if (error instanceof ImageRefError) return invalid(error.message);
    throw error;
  }

  // Hai request cùng khoá tới gần như cùng lúc: cái sau thấy việc của cái trước
  // sau khi tải xong ảnh, thay vì tạo trùng.
  const late = replay(input.idempotencyKey, caller.keyName, input.requestHash);
  if (late) return late;
  try {
    const task = taskService.create(input, images, {
      owner: caller.keyName,
      keyId: caller.keyId,
      origin,
      ua: req.headers.get('user-agent'),
      allowPrivate: !caller.remote,
    });
    return NextResponse.json(taskService.view(task), { status: 202, headers: corsHeaders });
  } catch (error) {
    if (isDailyLimitError(error)) return dailyLimitResponse(error, corsHeaders);
    throw error;
  }
}

export async function GET(req: NextRequest) {
  const caller = authorizeRequest(req, corsHeaders);
  if (caller instanceof NextResponse) return caller;
  const idsParam = req.nextUrl.searchParams.get('ids');
  if (idsParam !== null) {
    const ids = idsParam.split(',').map((s) => s.trim()).filter(Boolean);
    return NextResponse.json(
      { object: 'list', data: taskService.findMany(ids, caller.keyName).map((t) => taskService.view(t)) },
      { headers: corsHeaders },
    );
  }
  const requested = Number(req.nextUrl.searchParams.get('limit'));
  const limit = requested > 0 ? Math.min(requested, 100) : 20;
  return NextResponse.json(
    { object: 'list', data: taskService.list(caller.keyName, limit).map((t) => taskService.view(t)) },
    { headers: corsHeaders },
  );
}
