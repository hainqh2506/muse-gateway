import fs from 'node:fs';
import path from 'node:path';
import { NextRequest, NextResponse } from 'next/server';
import { authorizeRequest } from '@/lib/apiGuard';
import { MEDIA_DIR, markMediaServed } from '@/lib/mediaStore';
import { taskService } from '@/lib/tasks';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key',
};

type Props = { params: Promise<{ id: string }> };

export async function OPTIONS() {
  return new NextResponse(null, { status: 200, headers: corsHeaders });
}

/** GET /v1/tasks/{id}/content — Authenticated direct download of the task's final media file. */
export async function GET(req: NextRequest, { params }: Props) {
  const caller = authorizeRequest(req, corsHeaders);
  if (caller instanceof NextResponse) return caller;

  const task = taskService.find((await params).id, caller.keyName);
  if (!task) {
    return NextResponse.json(
      { error: { message: 'Task not found.', type: 'not_found_error' } },
      { status: 404, headers: corsHeaders },
    );
  }
  if (task.status !== 'succeeded') {
    return NextResponse.json(
      { error: { message: `Task is ${task.status}, not ready for download.`, type: 'conflict_error' } },
      { status: 409, headers: corsHeaders },
    );
  }

  const final = task.media[task.media.length - 1];
  if (!final?.url) {
    return NextResponse.json(
      { error: { message: 'Task produced no downloadable file.', type: 'not_found_error' } },
      { status: 404, headers: corsHeaders },
    );
  }

  const match = final.url.match(/\/api\/media\/([^/?#]+)/);
  if (!match) {
    return NextResponse.redirect(final.url, 302);
  }

  const name = decodeURIComponent(match[1]);
  if (!name || name !== path.basename(name)) {
    return NextResponse.json(
      { error: { message: 'Invalid media filename.', type: 'not_found_error' } },
      { status: 404, headers: corsHeaders },
    );
  }

  const filePath = path.join(MEDIA_DIR, name);
  if (!fs.existsSync(filePath)) {
    return NextResponse.json(
      { error: { message: 'File has expired and was removed from storage.', type: 'expired_error' } },
      { status: 410, headers: corsHeaders },
    );
  }

  const data = fs.readFileSync(filePath);
  const ext = path.extname(name).toLowerCase();
  const contentType = MIME[ext] || 'application/octet-stream';
  markMediaServed(name);

  return new NextResponse(data, {
    status: 200,
    headers: {
      ...corsHeaders,
      'Content-Type': contentType,
      'Content-Length': String(data.length),
      'Content-Disposition': `attachment; filename="${task.id}${ext}"`,
      'Cache-Control': 'private, max-age=3600',
    },
  });
}
