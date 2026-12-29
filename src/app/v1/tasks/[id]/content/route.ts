import { NextRequest, NextResponse } from 'next/server';
import { authorizeRequest } from '@/lib/apiGuard';
import { contentError, serveResult } from '@/lib/taskContent';
import { taskService } from '@/lib/tasks';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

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
  if (!task) return contentError(404, 'not_found_error', 'Task not found.', corsHeaders);
  if (task.status !== 'succeeded') {
    return contentError(409, 'conflict_error', `Task is ${task.status}, not ready for download.`, corsHeaders);
  }
  const final = task.media[task.media.length - 1];
  if (!final?.url) return contentError(404, 'not_found_error', 'Task produced no downloadable file.', corsHeaders);
  return serveResult(final.url, task.id, corsHeaders);
}
