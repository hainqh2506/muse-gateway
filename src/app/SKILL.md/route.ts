import { NextRequest, NextResponse } from 'next/server';
import { buildSkillMd } from '@/lib/agentSkill';
import { musePool } from '@/lib/musePool';
import { publicOrigin } from '@/lib/requestOrigin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const overrideOrigin = req.nextUrl.searchParams.get('origin')?.trim();
  const origin = overrideOrigin && /^https?:\/\//i.test(overrideOrigin) ? overrideOrigin : publicOrigin(req);
  const combos = musePool.getCombos().map((c) => ({ name: c.name, kind: c.kind }));
  const content = buildSkillMd(origin, combos);
  const download = req.nextUrl.searchParams.get('download') === '1';

  return new NextResponse(content, {
    status: 200,
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      ...(download ? { 'Content-Disposition': 'attachment; filename="SKILL.md"' } : {}),
    },
  });
}
