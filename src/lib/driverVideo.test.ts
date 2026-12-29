// Chạy trọn vòng gửi – chờ – lấy file của driver trên một "Muse giả" chạy ở
// máy này, bằng Chrome thật. Không tài khoản, không ra mạng.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import puppeteer, { type Browser, type Page } from 'puppeteer-core';

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-driver-'));
process.env.MUSE_DATA_DIR = dataRoot;
process.env.MUSE_VIDEO_OPEN_TIMEOUT_MS = '10000';

const { museDriver } = await import('./museDriver.ts');
const { musePool } = await import('./musePool.ts');
const { taskService } = await import('./tasks.ts');
const { getBrowserExecutable } = await import('./museService.ts');
const { TIMING } = await import('./videoCard.ts');
const { MediaFetchError } = await import('./mediaResult.ts');

const chrome = getBrowserExecutable();
const skip = !chrome;
const PROMPT = 'Tạo video 8 giây: con mèo chạy trên bãi biển';

/** Trạng thái phía "máy chủ Muse": còn nguyên khi trang tải lại. */
let muse = { prompts: 0, loads: 0, scenario: '' };
let browser: Browser;
let page: Page;
let server: http.Server;
let origin = '';

const client = `
  const chat = document.querySelector('section');
  const add = (html) => chat.insertAdjacentHTML('beforeend', html);
  const mount = (where, body) => { const v = document.createElement('video');
    v.src = URL.createObjectURL(new Blob([body], { type: 'video/mp4' })); where.append(v); return v; };
  const showCard = (onopen) => { add('<div data-hatch-video-wrapper="true" data-hatch-thread-media="kq" aria-label="meo-8s-final.mp4" style="width:300px;height:200px"><span>0:08</span></div>');
    const c = chat.lastElementChild; c.onclick = () => onopen && onopen(c); };
  const good = (c) => mount(c, 'final-bytes');
  const bubble = () => add('<div class="group/msg ms-auto"><p>You: ${PROMPT}</p></div>');
  const say = (t) => add('<div class="group/msg"><p>' + t + '</p></div>');
  const ta = document.querySelector('textarea');
  ta.addEventListener('keydown', (e) => { if (e.key !== 'Enter' || !ta.value) return; e.preventDefault(); ta.value = '';
    fetch('/prompt', { method: 'POST' }); bubble(); onSent(); });
`;
const SCENARIOS: Record<string, string> = {
  // Đoạn xem trước 5 giây hiện trước, bản cuối 8 giây tới sau.
  previewFirst: `function onSent() { say('Mình bắt đầu nhé');
      add('<div id="x"></div>'); const p = mount(document.getElementById('x'), 'preview'); p.style.width = '300px';
      Object.defineProperty(p, 'duration', { get: () => 5 });
      setTimeout(() => showCard(good), 6000); }`,
  markedPreview: `function onSent() { say('Mình bắt đầu nhé');
      add('<div data-testid="hatch-chat-attachment-video" id="x"></div>'); const p = mount(document.getElementById('x'), 'preview');
      Object.defineProperty(p, 'duration', { get: () => 5 });
      setTimeout(() => showCard(good), 6000); }`,
  // Video trang trí của Muse nằm cạnh thẻ kết quả thật.
  decorBeside: `function onSent() { say('Xong rồi'); add('<div id="x" style="width:400px"></div>');
      const p = mount(document.getElementById('x'), 'decor'); p.style.width = '100%'; Object.defineProperty(p, 'duration', { get: () => 5 });
      showCard(good); }`,
  // Thẻ hỏng ở lần xem đầu, tải lại trang thì mở được.
  goodAfterReload: `function onSent() { say('Xong rồi'); showCard(null); } if (LOADS > 1) { bubble(); say('Xong rồi'); showCard(good); }`,
  neverOpens: `function onSent() { say('Xong rồi'); showCard(null); } if (LOADS > 1) { bubble(); say('Xong rồi'); showCard(null); }`,
  // Mất kết nối đẩy: video xong mà trang không biết cho tới khi tải lại.
  deadSocket: `function onSent() { say('Để mình làm'); } if (LOADS > 1) { bubble(); say('Để mình làm'); showCard(good); }`,
};

before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/prompt') muse.prompts++;
    if (req.url !== '/thread/abc') return res.end();
    muse.loads++;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<main><section style="width:600px"></section><form><textarea></textarea></form></main>
      <script>const LOADS = ${muse.loads};${client}${SCENARIOS[muse.scenario]}</script>`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  if (chrome) browser = await puppeteer.launch({ executablePath: chrome.path, headless: true });
  Object.assign(TIMING, { pollMs: 50, silentMs: 1000, reactedMs: 2000, silentReloadMs: 6000 });
});
after(async () => {
  await browser?.close();
  server.close();
  fs.rmSync(dataRoot, { recursive: true, force: true });
  setImmediate(() => process.exit());
});
beforeEach(async () => {
  await page?.close();
  page = await browser?.newPage();
});

const run = async (scenario: string) => {
  muse = { prompts: 0, loads: 0, scenario };
  await page.goto(`${origin}/thread/abc`);
  return (museDriver as any).sendAndAwaitReply(page, PROMPT, null, null, undefined, false, null, true, 1, true, 8);
};
const bodies = (result: any) =>
  result.media.map((url: string) => fs.readFileSync(path.join(dataRoot, 'data/media', path.basename(url)), 'utf8'));

for (const scenario of ['previewFirst', 'markedPreview']) {
  test(`đoạn 5 giây hiện trước bản cuối: chỉ trả bản cuối (${scenario})`, { skip }, async () => {
    const result = await run(scenario);
    assert.deepEqual(bodies(result), ['final-bytes']);
    assert.deepEqual([result.mediaInfo[0].duration_sec, result.partial, muse.prompts], [8, false, 1]);
  });
}

test('có thẻ kết quả thật thì video trang trí không làm chờ thêm', { skip }, async () => {
  const started = Date.now();
  assert.deepEqual(bodies(await run('decorBeside')), ['final-bytes']);
  assert.ok(Date.now() - started < 12_000);
});

test('mở thẻ hỏng thì lấy lại trong cùng cuộc chat, không gửi lại lời nhắc', { skip }, async () => {
  const result = await run('goodAfterReload');
  assert.deepEqual(bodies(result), ['final-bytes']);
  assert.deepEqual([muse.prompts, muse.loads], [1, 2]);
});

test('trang mất kết nối: tải lại thì thấy video, không tạo lại', { skip }, async () => {
  const result = await run('deadSocket');
  assert.deepEqual(bodies(result), ['final-bytes']);
  assert.deepEqual([muse.prompts, muse.loads], [1, 2]);
});

test('tải lại vẫn không lấy được: lỗi riêng, có chỗ xem lại và bản chẩn đoán sạch', { skip }, async () => {
  await assert.rejects(run('neverOpens'), (error: any) => {
    assert.equal(error.code, 'media_fetch_failed');
    assert.equal(error.threadUrl, `${origin}/thread/abc`);
    return true;
  });
  assert.equal(muse.prompts, 1);
  const dir = path.join(dataRoot, 'data/debug');
  const reports = fs.readdirSync(dir).filter((name) => name.startsWith('media-'));
  assert.ok(reports.length >= 2);
  const text = fs.readFileSync(path.join(dir, reports.at(-1)!), 'utf8');
  assert.match(text, /readyState|"videos"/);
  assert.doesNotMatch(text, /con mèo|meo-8s|127\.0\.0\.1|abc/);
});

test('lỗi lấy file: pool không đổi tài khoản, task không tự tạo lại', async () => {
  fs.mkdirSync(path.join(dataRoot, 'data'), { recursive: true });
  fs.writeFileSync(
    path.join(dataRoot, 'data/sessions.json'),
    JSON.stringify(['a', 'b'].map((id) => ({ id, name: id, cookies: 'hatch_sess=x', createdAt: 1 }))),
  );
  let calls = 0;
  (museDriver as any).chat = async () => {
    calls++;
    const error = new MediaFetchError('https://muse.test/thread/1');
    error.accountId = 'a';
    throw error;
  };
  assert.ok(musePool.getState().accounts.length >= 2);
  const task = taskService.create(
    { model: 'muse-video', prompt: 'mèo', images: [], durationSec: 8, ratio: null, count: 1, voice: null, language: null, speed: null, newChat: true, thread: null, account: null, sourceTask: null, sourceIndex: null, idempotencyKey: null, webhookUrl: null, webhookSecret: null },
    [],
    { owner: 'open', origin: 'http://gw', ua: null, allowPrivate: true },
  );
  for (let i = 0; i < 100 && task.status !== 'failed'; i++) await new Promise((r) => setTimeout(r, 50));
  const view = taskService.view(task);
  assert.deepEqual([calls, view.status, view.error_code, view.thread_url, view.retry_count], [1, 'failed', 'media_fetch_failed', 'https://muse.test/thread/1', 0]);
});
