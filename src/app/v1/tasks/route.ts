import fs from 'node:fs';
import path from 'node:path';
import { NextRequest, NextResponse } from 'next/server';
import { apiKeyService } from '@/lib/apiKeys';
import { authorizeRequest } from '@/lib/apiGuard';
import { assertDialableUrl, ImageRefError, loadImageRefs } from '@/lib/imageRefs';
import { MEDIA_DIR } from '@/lib/mediaStore';
import { musePool } from '@/lib/musePool';
import { publicOrigin } from '@/lib/requestOrigin';
import { MAX_SPEECH_TASK_CHARS, speechTextError } from '@/lib/speech';
import { MAX_TASK_IMAGES, parseTaskInput, SOURCE_MODEL } from '@/lib/taskInput';
import { type SourceRefs, taskService, taskView } from '@/lib/tasks';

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

const invalid = (message: string, status = 400) =>
  NextResponse.json(
    { error: { message, type: 'invalid_request_error' } },
    { status, headers: corsHeaders },
  );

export async function OPTIONS() {
  return new NextResponse(null, { status: 200, headers: corsHeaders });
}

export async function POST(req: NextRequest) {
  const caller = authorizeRequest(req, corsHeaders);
  if (caller instanceof NextResponse) return caller;

  const body = await req.json().catch(() => null);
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

  if (!apiKeyService.allowsModel(caller.apiKey, input.model)) {
    return NextResponse.json(
      { error: { message: `This API key is not allowed to use model "${input.model}".`, type: 'permission_error' } },
      { status: 403, headers: corsHeaders },
    );
  }
  if (!input.idempotencyKey) {
    const headerKey = req.headers.get('idempotency-key')?.trim();
    if (headerKey) input.idempotencyKey = headerKey;
  }
  if (input.idempotencyKey) {
    const existing = taskService.findByIdempotencyKey(input.idempotencyKey, caller.keyName);
    if (existing) return NextResponse.json(taskView(existing), { headers: corsHeaders });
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
  } catch (error) {
    if (error instanceof ImageRefError) return invalid(error.message);
    throw error;
  }

  const task = taskService.create(input, images, {
    owner: caller.keyName,
    origin,
    ua: req.headers.get('user-agent'),
    allowPrivate: !caller.remote,
  });
  return NextResponse.json(taskService.view(task), { status: 202, headers: corsHeaders });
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
