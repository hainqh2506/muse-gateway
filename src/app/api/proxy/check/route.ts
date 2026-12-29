import { NextRequest, NextResponse } from 'next/server';
import { checkProxyGeo } from '@/lib/proxyFetch';
import { effectiveProxy } from '@/lib/settings';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** POST { proxy?: string | null, useDefault?: boolean }
 *  Checks the egress IP, country and latency through the given proxy
 *  (or the global defaultProxy when useDefault is true, or direct if empty). */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const targetProxy =
      typeof body.proxy === 'string' && body.proxy.trim()
        ? body.proxy.trim()
        : body.useDefault
          ? effectiveProxy(null)
          : null;
    const result = await checkProxyGeo(targetProxy);
    return NextResponse.json(result, { status: result.ok ? 200 : 502 });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: err?.message || 'Proxy không hợp lệ' },
      { status: 400 },
    );
  }
}
