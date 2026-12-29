import { NextRequest, NextResponse } from 'next/server';
import { apiKeyService } from '@/lib/apiKeys';
import { authorizeRequest } from '@/lib/apiGuard';
import { usageToday } from '@/lib/keyQuota';
import { musePool } from '@/lib/musePool';
import { taskService } from '@/lib/tasks';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key',
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 200, headers: corsHeaders });
}

/** GET /v1/status — Pool readiness, queue depth, and estimated video ETA for clients/agents. */
export async function GET(req: NextRequest) {
  const caller = authorizeRequest(req, corsHeaders);
  if (caller instanceof NextResponse) return caller;

  const state = musePool.getState();
  const ready = state.accounts.filter((a) => a.enabled && a.cooldownRemainingMs <= 0 && a.status !== 'busy').length;
  const busy = state.accounts.filter((a) => a.enabled && a.status === 'busy').length;
  const cooldown = state.accounts.filter((a) => a.enabled && a.cooldownRemainingMs > 0).length;
  const disabled = state.accounts.filter((a) => !a.enabled).length;
  const taking = state.accounts.filter((a) => a.enabled && a.cooldownRemainingMs <= 0).length;
  const queue = taskService.queueStats(taking);

  const baseModels = ['muse-video', 'muse-image', 'muse-voice', 'muse-chat'];
  const combos = musePool.getCombos().map((c) => c.name);
  const models = [...baseModels, ...combos].filter((m) => apiKeyService.allowsModel(caller.apiKey, m));

  return NextResponse.json(
    {
      object: 'status',
      pool: {
        strategy: state.strategy,
        total_accounts: state.accounts.length,
        ready_accounts: ready,
        busy_accounts: busy,
        cooldown_accounts: cooldown,
        disabled_accounts: disabled,
      },
      queue: {
        active_tasks: queue.activeTasks,
        video_eta_seconds: queue.videoEtaSeconds,
      },
      models,
      // Chỉ số của chính key đang gọi; gọi không cần key thì không có trần.
      ...(caller.apiKey === 'open' ? {} : { usage_today: usageToday(caller.apiKey) }),
    },
    { headers: corsHeaders },
  );
}
