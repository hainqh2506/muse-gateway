import { NextRequest, NextResponse } from 'next/server';
import { deleteSessionProfile, findSessionByCookies, getSavedSessions, saveSessionProfile } from '@/lib/museService';
import { musePool } from '@/lib/musePool';

export async function GET() {
  const sessions = getSavedSessions();
  return NextResponse.json(sessions);
}

export async function DELETE(req: NextRequest) {
  const deadOnly = req.nextUrl.searchParams.get('dead') === '1';
  if (!deadOnly) {
    return NextResponse.json({ error: 'Use ?dead=1 to delete expired sessions.' }, { status: 400 });
  }
  const dead = getSavedSessions().filter((s) => s.lastStatus === 'invalid');
  for (const s of dead) {
    deleteSessionProfile(s.id);
    musePool.removeAccountFromCombos(s.id);
  }
  return NextResponse.json({ removed: dead.length });
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    if (!body.cookies) {
      return NextResponse.json({ error: 'Thiếu cookie' }, { status: 400 });
    }

    // Same account already saved (same hatch_sess / same cookie string)? Refresh the
    // existing entry's cookies instead of creating a duplicate card.
    const existing = findSessionByCookies(body.cookies);
    if (existing && existing.id !== body.id) {
      const session = saveSessionProfile({ id: existing.id, name: existing.name, cookies: body.cookies });
      return NextResponse.json({ success: true, session, deduped: true });
    }

    const session = saveSessionProfile(body);
    return NextResponse.json({ success: true, session });
  } catch (err: any) {
    return NextResponse.json({ error: 'Lỗi khi lưu: ' + err?.message }, { status: 500 });
  }
}
