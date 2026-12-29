// Runs the in-page reader on a small page shaped like Muse's chat, in a real
// headless Chrome. No Muse account, no network. Skipped where no Chrome is found.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import puppeteer, { type Browser, type Page } from 'puppeteer-core';
import { mediaDiagnostics, readReply } from './driverPage';
import { getBrowserExecutable, sessionUnverified } from './museService';
import { pollDelayMs } from './pollPace';
import { collectVideoCard, TIMING } from './videoCard';

const chrome = getBrowserExecutable();
const PROMPT = 'Tạo video con mèo đang chạy trên bãi biển lúc hoàng hôn';
let browser: Browser;
let page: Page;

const card = (id: string, inner: string) =>
  `<div data-hatch-video-wrapper="true" data-hatch-thread-media="${id}" aria-label="${id}.mp4" onclick="openCard()">${inner}</div>`;
const chat = (reply: string, older = '') => `
  <main><section class="col">${older}
    <div class="group/msg ms-auto"><p>${PROMPT}</p></div>
    <div class="group/msg"><p>Video của bạn đã xong</p></div>
    ${reply}
  </section><form><textarea></textarea></form></main>
  <script>
    function openCard() {
      setTimeout(() => {
        const v = document.createElement('video');
        v.src = URL.createObjectURL(new Blob(['mp4'], { type: 'video/mp4' }));
        document.body.append(v);
      }, 300);
    }
  </script>`;

before(async () => {
  if (chrome) browser = await puppeteer.launch({ executablePath: chrome.path, headless: true });
  page = await browser?.newPage();
});
after(async () => { await browser?.close(); });

const read = async (html: string) => {
  await page.setContent(html);
  return page.evaluate(readReply, PROMPT);
};

test('a click-to-load video card counts as the reply video', { skip: !chrome }, async () => {
  const got = await read(chat(card('meo', '<img src="data:,"><span>1:05</span>')));
  assert.deepEqual(got.media, [{ src: 'muse-video:meo', name: 'meo.mp4', kind: 'video', durationSec: 65 }]);
  assert.match(got.reply, /Video của bạn đã xong/);
  const opened = await collectVideoCard(page, 'meo', { timeoutMs: 5000 });
  assert.equal(opened?.file?.bytes.toString(), 'mp4');
});

test('a card still rendering, an older card and an unknown card are left alone', { skip: !chrome }, async () => {
  const rendering = await read(chat(`<div data-slot="skeleton">${card('dang-tao', '')}</div>`));
  assert.deepEqual(rendering.media, []);
  const older = await read(chat('', card('cu', '<span>0:10</span>')));
  assert.deepEqual(older.media, []);
  await page.setContent(chat(card('truoc', '<span>0:10</span>')));
  await page.evaluate(() => { (window as any).__musePreMedia = new Set(['muse-video:truoc']); });
  assert.deepEqual((await page.evaluate(readReply, PROMPT)).media, []);
  assert.equal(await collectVideoCard(page, 'khong-co', { timeoutMs: 300 }), null);
});

test('a card that already carries its video is listed once', { skip: !chrome }, async () => {
  const got = await read(chat(card('co-san', '<div data-hatch-video-src="https://muse.test/a.mp4"></div><span>0:10</span>')));
  assert.deepEqual(got.media.map((m) => m.src), ['https://muse.test/a.mp4']);
});

// ---- Mở thẻ khi trang chậm hoặc giao diện đổi. Các mốc chờ rút ngắn 20 lần:
// "tải 60 giây" ở đây là 3 giây. MUSE_TEST_SLOW=1 chạy đúng mốc thật.
const REAL = process.env.MUSE_TEST_SLOW === '1';
const SCALE = REAL ? 1 : 20;
if (!REAL) Object.assign(TIMING, { pollMs: 50, silentMs: 1000, reactedMs: 3000 });

/** Thẻ video giả: `onOpen` là mã chạy khi thẻ bị bấm; `clicks` đếm số lần bấm. */
const fakeCard = (script: string, extra = '') => `
  <main><section><div class="group/msg ms-auto"><p>${PROMPT}</p></div><div class="group/msg"><p>Xong</p></div>
    <div data-testid="hatch-chat-attachment-video">
      <div id="card" data-hatch-video-wrapper="true" data-hatch-thread-media="v1" aria-label="tên bí mật.mp4" style="width:300px;height:200px">
        <span>0:08</span></div>${extra}</div>
  </section><form><textarea></textarea></form></main>
  <script>
    let clicks = 0;
    const card = document.getElementById('card');
    const mount = (where, body) => {
      const v = document.createElement('video');
      v.src = URL.createObjectURL(new Blob([body || 'final'], { type: 'video/mp4' }));
      where.append(v);
    };
    ${script}
  </script>`;
const collect = async (html: string, timeoutMs = 180_000 / SCALE, signal?: AbortSignal) => {
  await page.goto('about:blank'); // vùng biến mới cho kịch bản của ca này
  await page.setContent(html);
  const got = await collectVideoCard(page, 'v1', { expectedSec: 8, timeoutMs, signal });
  return { body: got?.file?.bytes.toString() ?? null, clicks: await page.evaluate('clicks') };
};
const skip = !chrome;

test('thẻ tải chậm 60 giây có vòng quay: chờ tiếp, không bấm chồng', { skip }, async () => {
  const got = await collect(fakeCard(`card.onclick = () => { clicks++;
    card.innerHTML += '<i class="animate-spin"></i>'; setTimeout(() => mount(card), ${60_000 / SCALE}); };`));
  assert.deepEqual(got, { body: 'final', clicks: 1 });
});

test('thẻ tải chậm 60 giây không có dấu hiệu gì: vẫn lấy được', { skip }, async () => {
  const got = await collect(fakeCard(`card.onclick = () => { if (!clicks++) setTimeout(() => mount(document.body), ${60_000 / SCALE}); };`));
  assert.equal(got.body, 'final');
});

test('thẻ cần bấm hai lần', { skip }, async () => {
  const got = await collect(fakeCard(`card.onclick = () => { if (++clicks === 2) mount(card); };`));
  assert.deepEqual(got, { body: 'final', clicks: 2 });
});

test('thẻ chỉ nhận chuột thật, chỉ có nút phát, hoặc chỉ tải về được', { skip }, async () => {
  const mouse = await collect(fakeCard(`card.onclick = (e) => { clicks++; if (e.isTrusted) mount(card); };`));
  assert.equal(mouse.body, 'final');
  const play = await collect(fakeCard(`document.getElementById('p').onclick = () => { clicks++; mount(document.body); };`, '<button id="p" aria-label="Play"></button>'));
  assert.deepEqual(play, { body: 'final', clicks: 1 });
  const save = await collect(
    fakeCard(
      `document.getElementById('d').onclick = () => { clicks++; const a = document.createElement('a'); a.download = 'x.mp4';
        a.href = URL.createObjectURL(new Blob(['final'])); a.click(); URL.revokeObjectURL(a.href); };`,
      '<button id="d" aria-label="Tải xuống"></button>',
    ),
  );
  assert.deepEqual(save, { body: 'final', clicks: 1 });
});

test('thẻ đã tự nạp video thì khỏi bấm; ảnh động đại diện không bị nhận nhầm', { skip }, async () => {
  const ready = await collect(fakeCard('mount(card); card.onclick = () => { clicks++; };'));
  assert.deepEqual(ready, { body: 'final', clicks: 0 });
  const avatar = await collect(
    fakeCard(`card.onclick = () => { if (clicks++) return; mount(document.body, 'avatar'); const v = document.body.lastElementChild;
      Object.defineProperty(v, 'duration', { get: () => 5 }); setTimeout(() => mount(card), 500); };`),
  );
  assert.equal(avatar.body, 'final');
});

test('thẻ không bao giờ tải: dừng đúng hạn, hủy được, chẩn đoán không lộ chữ', { skip }, async () => {
  const html = fakeCard(`card.onclick = () => { clicks++; };`, '<a href="https://bi-mat.test/x">thư bí mật a@b.co</a>');
  const started = Date.now();
  assert.equal((await collect(html, 4000)).body, null);
  assert.ok(Date.now() - started < 8000);
  const report = JSON.stringify(await page.evaluate(mediaDiagnostics));
  assert.match(report, /data-hatch-video-wrapper/);
  assert.doesNotMatch(report, /bí mật|bi-mat|a@b\.co|v1/);
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 300);
  const abortedAt = Date.now();
  assert.equal((await collect(html, 60_000, stop.signal)).body, null);
  assert.ok(Date.now() - abortedAt < 3000);
});

// Video trang trí 5 giây Muse luôn hiện, cùng nguồn ở hai chỗ (đo từ trang thật).
const DECOR = '<div style="position:relative;width:400px;height:300px"><video class="absolute inset-0 size-full" src="blob:null/x" style="width:100%"></video></div>';

test('video trang trí không phải kết quả và không kéo dài thời gian chờ', { skip }, async () => {
  const alone = await read(chat(DECOR));
  assert.deepEqual([alone.media, alone.busy, alone.waiting], [[], false, false]);
  const beside = await read(chat(DECOR + card('kq', '<span>0:08</span>')));
  assert.deepEqual([beside.media.map((m) => m.src), beside.busy, beside.waiting], [['muse-video:kq'], false, false]);
});

test('chỉ câu nói đang làm mới được chờ thêm; từ chối và hỏi lại thì không', { skip }, async () => {
  const say = async (text: string) => (await read(chat('').replace('Video của bạn đã xong', text) + DECOR)).waiting;
  assert.equal(await say('Mình đang tạo video, sẽ hiển thị ở đây khi xong.'), true);
  assert.equal(await say('Mình không thể tạo video này vì đang xử lý nội dung nhạy cảm.'), false);
  assert.equal(await say('Trước khi tạo, bạn muốn nhân vật nào xuất hiện?'), false);
  assert.equal(await say('Đây là video của bạn.'), false);
});

test('a check that never got an answer is not a dead login', () => {
  for (const status of [0, 408, 429, 502]) assert.equal(sessionUnverified({ valid: false, status }), true, String(status));
  for (const status of [401, 403]) assert.equal(sessionUnverified({ valid: false, status }), false, String(status));
  assert.equal(sessionUnverified({ valid: true, status: 200 }), false);
});

test('a quiet media render is polled slower; text and fresh changes are not', () => {
  assert.equal(pollDelayMs(true, 60000, 30000), 2000);
  assert.equal(pollDelayMs(true, 60000, 1000), 400);
  assert.equal(pollDelayMs(true, 5000, 5000), 400);
  assert.equal(pollDelayMs(false, 60000, 30000), 400);
});
