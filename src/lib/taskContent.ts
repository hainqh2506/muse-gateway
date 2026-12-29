import fs from 'node:fs';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { MEDIA_DIR, markMediaServed } from './mediaStore';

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

export const contentError = (status: number, type: string, message: string, headers: Record<string, string>) =>
  NextResponse.json({ error: { message, type } }, { status, headers });

/** Trả thẳng file kết quả đứng sau `url`; dùng chung cho cả task lẫn từng cảnh. */
export function serveResult(url: string, downloadName: string, headers: Record<string, string>): NextResponse {
  const match = url.match(/\/api\/media\/([^/?#]+)/);
  if (!match) return NextResponse.redirect(url, 302);

  const name = decodeURIComponent(match[1]);
  if (!name || name !== path.basename(name)) {
    return contentError(404, 'not_found_error', 'Invalid media filename.', headers);
  }
  const filePath = path.join(MEDIA_DIR, name);
  if (!fs.existsSync(filePath)) {
    return contentError(410, 'expired_error', 'File has expired and was removed from storage.', headers);
  }

  const data = fs.readFileSync(filePath);
  const ext = path.extname(name).toLowerCase();
  markMediaServed(name);
  return new NextResponse(data, {
    status: 200,
    headers: {
      ...headers,
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': String(data.length),
      'Content-Disposition': `attachment; filename="${downloadName}${ext}"`,
      'Cache-Control': 'private, max-age=3600',
    },
  });
}
