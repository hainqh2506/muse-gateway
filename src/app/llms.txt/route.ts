import { NextRequest, NextResponse } from 'next/server';
import { buildLlmsTxt } from '@/lib/agentSkill';
import { musePool } from '@/lib/musePool';
import { publicOrigin } from '@/lib/requestOrigin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const overrideOrigin = req.nextUrl.searchParams.get('origin')?.trim();
  const origin = overrideOrigin && /^https?:\/\//i.test(overrideOrigin) ? overrideOrigin : publicOrigin(req);
  const combos = musePool.getCombos().map((c) => ({ name: c.name, kind: c.kind }));
  const content = buildLlmsTxt(origin, combos);

  return new NextResponse(content, {
    status: 200,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    },
  });
}
