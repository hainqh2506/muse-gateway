import { NextResponse } from 'next/server';
import { cmdMode } from '@/lib/toolBridge';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  return NextResponse.json({
    cmdMode: cmdMode(),
    baseUrl: 'http://localhost:1412/v1',
    model: 'muse-web',
    apiKeyHint: 'không bắt buộc auth (local) — điền gì cũng được',
  });
}
