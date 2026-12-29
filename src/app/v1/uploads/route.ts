import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { authorizeRequest } from '@/lib/apiGuard';
import { persistMediaFile, UPLOAD_TTL_MS } from '@/lib/mediaStore';
import { publicOrigin } from '@/lib/requestOrigin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key',
};

const invalid = (message: string, status = 400) =>
  NextResponse.json(
    { error: { message, type: 'invalid_request_error' } },
    { status, headers: corsHeaders },
  );

export async function OPTIONS() {
  return new NextResponse(null, { status: 200, headers: corsHeaders });
}

/** POST /v1/uploads — multipart upload (field "file") for reference images.
 *  Returns a temporary URL served by this gateway (valid 72h) that can be
 *  passed directly into POST /v1/tasks (`images`, `image_url`, or `reference_images`). */
export async function POST(req: NextRequest) {
  const caller = authorizeRequest(req, corsHeaders);
  if (caller instanceof NextResponse) return caller;

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return invalid('Expected multipart/form-data with a "file" field.');
  }

  const file = form.get('file');
  if (!file || typeof file === 'string') {
    return invalid('Missing "file" field in multipart/form-data.');
  }

  const mime = (file.type || '').split(';')[0].trim().toLowerCase();
  const ext = MIME_TO_EXT[mime];
  if (!ext) {
    return invalid(`Unsupported file type "${mime || 'unknown'}". Allowed: JPG, PNG, WEBP, GIF.`);
  }
  if (file.size <= 0) {
    return invalid('Uploaded file is empty.');
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return invalid(`File is too large (max ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB).`, 413);
  }

  const buf = Buffer.from(await file.arrayBuffer());
  const filename = `upload-${crypto.randomUUID()}${ext}`;
  const relPath = persistMediaFile(filename, buf);
  const url = `${publicOrigin(req)}${relPath}`;
  const expiresAt = new Date(Date.now() + UPLOAD_TTL_MS).toISOString();

  return NextResponse.json(
    {
      url,
      filename,
      content_type: mime,
      size: buf.length,
      expires_at: expiresAt,
    },
    { status: 201, headers: corsHeaders },
  );
}
