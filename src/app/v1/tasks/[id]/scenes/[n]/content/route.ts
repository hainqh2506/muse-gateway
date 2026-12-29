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

type Props = { params: Promise<{ id: string; n: string }> };

export async function OPTIONS() {
  return new NextResponse(null, { status: 200, headers: corsHeaders });
}

/** GET /v1/tasks/{id}/scenes/{n}/content — clip của cảnh `n` (đếm từ 0), tải
 *  được ngay khi cảnh đó xong, kể cả khi cả video còn đang làm hoặc đã hỏng. */
export async function GET(req: NextRequest, { params }: Props) {
  const caller = authorizeRequest(req, corsHeaders);
  if (caller instanceof NextResponse) return caller;

  const { id, n } = await params;
  const task = taskService.find(id, caller.keyName);
  if (!task) return contentError(404, 'not_found_error', 'Task not found.', corsHeaders);
  const scene = /^\d+$/.test(n) ? task.scenes?.[Number(n)] : undefined;
  if (!scene) return contentError(404, 'not_found_error', `Việc này không có cảnh số ${n} (đếm từ 0).`, corsHeaders);
  if (!scene.file) {
    return contentError(409, 'conflict_error', `Cảnh ${n} đang ở trạng thái ${scene.status}, chưa có file.`, corsHeaders);
  }
  return serveResult(`/api/media/${scene.file}`, `${task.id}-scene-${n}`, corsHeaders);
}
