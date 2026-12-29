import fs from 'node:fs';
import { NextResponse } from 'next/server';
import { batchesDir, syncAccountBatches } from '@/lib/accountBatch';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const dir = batchesDir();
  fs.mkdirSync(dir, { recursive: true });
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.toLowerCase().endsWith('.txt'))
    .sort();
  return NextResponse.json({ dir, files });
}

export async function POST() {
  try {
    const result = syncAccountBatches();
    return NextResponse.json(result);
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || 'Lỗi quét thư mục batches' }, { status: 500 });
  }
}
