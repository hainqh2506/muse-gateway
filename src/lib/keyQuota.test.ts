// Trần clip video mỗi ngày của từng API key, chạy qua đúng các route. "Muse" là
// hàm giả; không trình duyệt, không tài khoản, không ra mạng.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-quota-'));
process.env.MUSE_DATA_DIR = root;
delete process.env.MUSE_KEY_DAILY_LIMIT;
const USAGE = path.join(root, 'data/key-usage.json');

const { NextRequest } = await import('next/server');
const { musePool } = await import('./musePool.ts');
const { TaskService, taskService } = await import('./tasks.ts');
const { apiKeyService } = await import('./apiKeys.ts');
const { defaultDailyLimit, takeClips, usageToday } = await import('./keyQuota.ts');
const { createMcpBackend } = await import('./mcp/backend.ts');
const tasksRoute = await import('../app/v1/tasks/route.ts');
const statusRoute = await import('../app/v1/status/route.ts');
const chatRoute = await import('../app/v1/chat/completions/route.ts');
const responsesRoute = await import('../app/v1/responses/route.ts');
const keysRoute = await import('../app/api/keys/route.ts');
const retryRoute = await import('../app/api/tasks/[id]/retry/route.ts');

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
  setImmediate(() => process.exit()); // pool giữ các hẹn giờ
});

const video = () => ({ text: 'xong', media: ['/api/media/x.mp4'], accountId: 'acc' });
let reply: (options: any) => any = video;
(musePool as any).chat = async (options: any) => reply(options);
beforeEach(() => { reply = video; });

let keyNo = 0;
const newKey = (limit: number | null) => {
  const key = apiKeyService.create(`may-${++keyNo}`);
  apiKeyService.setDailyLimit(key.id, limit);
  return apiKeyService.list().find((k) => k.id === key.id)!;
};
type Key = ReturnType<typeof newKey>;
const used = (key: Key) => usageToday(key).used;
const send = async (route: any, key: Key | null, body: any, { idem = '', signal }: { idem?: string; signal?: AbortSignal } = {}) => {
  const res = await route.POST(
    new NextRequest('http://127.0.0.1:1412/', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key.key}` } : {}), ...(idem ? { 'idempotency-key': idem } : {}) },
      body: JSON.stringify(body),
      signal,
    }),
  );
  return { status: res.status, headers: res.headers, body: (await res.json()) as any };
};
const post = (key: Key, body: any = { prompt: 'mèo' }, idem = '') => send(tasksRoute, key, body, { idem });
const finished = async (id: string) => {
  for (let i = 0; i < 200; i++) {
    const task = taskService.find(id, 'open')!;
    if (!['queued', 'running'].includes(task.status)) return task;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('quá lâu');
};

test('hết lượt: 429 nói rõ, không tạo việc, việc đang chạy không sao; gửi trùng khoá không tính thêm', async () => {
  const key = newKey(2);
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  reply = async () => { await gate; return video(); };
  const first = await post(key, { prompt: 'a' }, 'k1');
  const second = await post(key, { prompt: 'b' });
  assert.deepEqual([first.status, second.status, used(key)], [202, 202, 2]);

  const over = await post(key, { prompt: 'c' });
  assert.deepEqual([over.status, over.body.error.code], [429, 'daily_limit']);
  assert.match(over.body.error.message, /đã dùng 2\/2 clip video hôm nay, còn 0 lượt; yêu cầu này cần 1\. Lượt đặt lại lúc 00:00 ngày \d\d\/\d\d/);
  const wait = Number(over.headers.get('retry-after'));
  assert.ok(wait > 0 && wait <= 25 * 3600, String(wait));
  assert.equal(taskService.list(key.name, 100).length, 2);

  const again = await post(key, { prompt: 'a' }, 'k1');
  assert.deepEqual([again.status, again.body.id, used(key)], [200, first.body.id, 2]);
  release();
  assert.deepEqual([(await finished(first.body.id)).status, (await finished(second.body.id)).status], ['succeeded', 'succeeded']);
  assert.equal(used(key), 2);
});

test('nhiều yêu cầu cùng lúc không vượt trần; key khác không bị ảnh hưởng', async () => {
  const key = newKey(3);
  const other = newKey(3);
  const got = await Promise.all(Array.from({ length: 8 }, (_, i) => post(key, { prompt: `v${i}` })));
  assert.deepEqual(got.map((r) => r.status).sort(), [202, 202, 202, 429, 429, 429, 429, 429]);
  assert.deepEqual([used(key), used(other)], [3, 0]);
  for (const r of got) if (r.status === 202) await finished(r.body.id);
});

test('không dựng được gì thì trả lại lượt; Muse đã dựng thì không', async () => {
  const key = newKey(5);
  const outcome = async (make: () => any) => {
    reply = make;
    await finished((await post(key)).body.id);
    return used(key);
  };
  assert.equal(await outcome(() => { throw new Error('this violates our content policy'); }), 0);
  assert.equal(await outcome(() => ({ text: 'chịu, không làm: nội dung', media: [] })), 0);
  assert.equal(await outcome(() => { throw Object.assign(new Error('không lấy được'), { code: 'media_fetch_failed', threadUrl: null, accountId: null }); }), 1);

  // Một chỗ chạy: việc đầu đang chạy, việc sau còn xếp hàng.
  reply = () => new Promise(() => {});
  const running = taskService.find((await post(key)).body.id, 'open')!;
  const queued = taskService.find((await post(key)).body.id, 'open')!;
  assert.deepEqual([running.status, queued.status, used(key)], ['running', 'queued', 3]);
  taskService.cancel(queued);
  assert.equal(used(key), 2);
  taskService.cancel(running);
  taskService.cancel(running);
  assert.equal(used(key), 2);
});

test('chỉ tính video; ảnh, giọng, chat thì không', async () => {
  const key = newKey(1);
  assert.equal((await post(key)).status, 202);
  for (const model of ['muse-image', 'muse-voice', 'muse-chat']) assert.equal((await post(key, { prompt: 'x', model })).status, 202, model);
  assert.equal(used(key), 1);
});

test('mặc định chung, trần riêng, và 0 = không giới hạn', async () => {
  const plain = newKey(null);
  assert.deepEqual([defaultDailyLimit(), usageToday(plain).limit, usageToday(newKey(7)).limit], [100, 100, 7]);
  try {
    process.env.MUSE_KEY_DAILY_LIMIT = '1';
    assert.ok(takeClips(plain.id, 1));
    assert.throws(() => takeClips(plain.id, 1), /1\/1/);
    process.env.MUSE_KEY_DAILY_LIMIT = '0';
    assert.ok(takeClips(plain.id, 500));
    assert.deepEqual([usageToday(plain).used, usageToday(plain).limit], [501, 0]);
    for (const bad of ['', 'abc', '-3']) {
      process.env.MUSE_KEY_DAILY_LIMIT = bad;
      assert.equal(defaultDailyLimit(), 100);
    }
  } finally {
    delete process.env.MUSE_KEY_DAILY_LIMIT;
  }
  const free = newKey(0);
  assert.ok(takeClips(free.id, 1000));
  assert.equal(used(free), 1000);
});

test('sang ngày mới theo giờ máy chủ thì đếm lại; lượt của hôm trước không trả vào hôm nay', async () => {
  const key = newKey(2);
  mock.timers.enable({ apis: ['Date'], now: new Date(2026, 4, 31, 23, 59, 30) });
  try {
    const late = takeClips(key.id, 2)!;
    assert.equal(usageToday(key).resets_at, new Date(2026, 5, 1).toISOString());
    assert.throws(() => takeClips(key.id, 1), (error: any) => error.retryAfterSec === 30 && /ngày 01\/06/.test(error.message));
    mock.timers.setTime(new Date(2026, 5, 1, 0, 0, 1).getTime());
    assert.equal(used(key), 0);
    takeClips(key.id, 1);
    const { returnClips } = await import('./keyQuota.ts');
    returnClips(late, 2);
    assert.equal(used(key), 1);
  } finally {
    mock.timers.reset();
  }
});

test('khởi động lại: số đếm còn nguyên, việc xếp lại không tính lần nữa, việc chết thì trả lượt', async () => {
  const key = newKey(5);
  reply = () => new Promise(() => {});
  await post(key, { prompt: 'đang chạy' });
  await post(key, { prompt: 'đang chờ' });
  assert.equal(used(key), 2);
  assert.equal(JSON.parse(fs.readFileSync(USAGE, 'utf8')).used[key.id], 2);
  const statuses = taskService.list(key.name, 10).map((t) => t.status).sort();
  assert.deepEqual(statuses, ['queued', 'running']);
  reply = video;
  const next = new TaskService();
  next.start();
  assert.equal(used(key), 1);
  for (let i = 0; i < 100 && !next.list(key.name, 10).some((t) => t.status === 'succeeded'); i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(next.list(key.name, 10).map((t) => t.status).sort(), ['failed', 'succeeded']);
  assert.equal(used(key), 1);
  for (const task of taskService.list(key.name, 10)) taskService.cancel(task); // dọn bản cũ trong bộ nhớ
});

test('/v1/status chỉ cho xem số của chính key đang gọi', async () => {
  const mine = newKey(9);
  const other = newKey(8);
  takeClips(mine.id, 4);
  takeClips(other.id, 6);
  const ask = async (headers: Record<string, string>) => (await statusRoute.GET(new NextRequest('http://127.0.0.1:1412/v1/status', { headers }))).json() as any;
  const body = await ask({ authorization: `Bearer ${mine.key}` });
  assert.deepEqual([body.usage_today.used, body.usage_today.limit, Object.keys(body.usage_today).sort()], [4, 9, ['limit', 'resets_at', 'used']]);
  assert.ok(Date.parse(body.usage_today.resets_at) > Date.now());
  assert.equal(typeof body.pool.ready_accounts, 'number');
  const text = JSON.stringify(body);
  for (const secret of [other.id, other.name, other.key, mine.key]) assert.ok(!text.includes(secret));
  apiKeyService.setRequireAuth(false);
  try {
    assert.equal('usage_today' in (await ask({})), false);
  } finally {
    apiKeyService.setRequireAuth(true);
  }
});

test('API quản lý key nhận dailyLimit và trả số đã dùng', async () => {
  const key = newKey(null);
  const patch = async (dailyLimit: any) => {
    const res = await keysRoute.PATCH(new Request('http://local/api/keys', { method: 'PATCH', body: JSON.stringify({ id: key.id, dailyLimit }) }));
    return { status: res.status, body: (await res.json()) as any };
  };
  assert.deepEqual([(await patch(12)).body.dailyLimit, (await patch(0)).body.usageToday.limit], [12, 0]);
  for (const bad of [-1, 1.5, 'nhiều', true]) assert.equal((await patch(bad)).status, 400, String(bad));
  assert.deepEqual([(await patch(null)).body.dailyLimit, usageToday(apiKeyService.list().find((k) => k.id === key.id)!).limit], [null, 100]);
  takeClips(key.id, 3);
  const list = (await (await keysRoute.GET(new Request('http://local/api/keys'))).json()) as any;
  const row = list.keys.find((k: any) => k.id === key.id);
  assert.deepEqual([row.usageToday.used, list.defaultDailyLimit, row.key.includes('…')], [3, 100, true]);
});

for (const [name, route, body] of [
  ['chat/completions', chatRoute, { model: 'muse-video', messages: [{ role: 'user', content: 'mèo' }] }],
  ['responses', responsesRoute, { model: 'muse-video', input: 'mèo', stream: false }],
] as const) {
  test(`video qua /v1/${name} cũng tính lượt`, async () => {
    const key = newKey(2);
    const ask = (more: any = {}, signal?: AbortSignal) => send(route, key, { ...body, ...more }, { signal });
    assert.equal((await ask({ idempotency_key: `${name}-1` })).status, 200);
    assert.equal((await ask({ idempotency_key: `${name}-1` })).status, 200); // pool trả kết quả cũ
    assert.equal(used(key), 1);
    reply = () => { throw new Error('hỏng'); };
    assert.equal((await ask()).status, 500);
    assert.equal(used(key), 1);
    // Bên gọi bỏ đi giữa chừng: Muse vẫn dựng tiếp.
    const leave = new AbortController();
    reply = () => { leave.abort(); throw new Error('aborted'); };
    await ask({}, leave.signal);
    assert.equal(used(key), 2);
    reply = video;
    const over = await ask();
    assert.deepEqual([over.status, over.body.error.code, !!over.headers.get('retry-after')], [429, 'daily_limit', true]);
    assert.equal((await ask({ model: 'muse-chat' })).status, 200);
  });
}

test('MCP và nút thử lại trên dashboard cũng theo trần', async () => {
  const key = newKey(1);
  const backend = createMcpBackend({ apiKey: key, keyName: key.name, keyId: key.id, remote: false }, { origin: 'http://gw', ua: null });
  const args = { model: 'muse-video', prompt: 'mèo', images: [], newChat: true } as any;
  const task = await backend.createTask(args);
  await finished(task.id);
  await assert.rejects(backend.createTask(args), /đã dùng 1\/1 clip/);
  const retry = () => retryRoute.POST(new NextRequest('http://127.0.0.1:1412/', { method: 'POST' }), { params: Promise.resolve({ id: task.id }) });
  const refused = await retry();
  assert.equal(refused.status, 429);
  assert.match(((await refused.json()) as any).error, /đã dùng 1\/1 clip/);
  apiKeyService.setDailyLimit(key.id, 2);
  const accepted = await retry();
  assert.deepEqual([accepted.status, used(key)], [201, 2]);
  await finished(((await accepted.json()) as any).task.id);
});
