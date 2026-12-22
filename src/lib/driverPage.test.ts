// Runs the in-page reader on a small page shaped like Muse's chat, in a real
// headless Chrome. No Muse account, no network. Skipped where no Chrome is found.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import puppeteer, { type Browser, type Page } from 'puppeteer-core';
import { openVideoCard, readReply } from './driverPage';
import { getBrowserExecutable, sessionUnverified } from './museService';
import { pollDelayMs } from './pollPace';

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
  const opened = await page.evaluate(openVideoCard, 'meo', 5000);
  assert.match(opened?.src ?? '', /^blob:/);
});

test('a card still rendering, an older card and an unknown card are left alone', { skip: !chrome }, async () => {
  const rendering = await read(chat(`<div data-slot="skeleton">${card('dang-tao', '')}</div>`));
  assert.deepEqual(rendering.media, []);
  const older = await read(chat('', card('cu', '<span>0:10</span>')));
  assert.deepEqual(older.media, []);
  await page.setContent(chat(card('truoc', '<span>0:10</span>')));
  await page.evaluate(() => { (window as any).__musePreMedia = new Set(['muse-video:truoc']); });
  assert.deepEqual((await page.evaluate(readReply, PROMPT)).media, []);
  assert.equal(await page.evaluate(openVideoCard, 'khong-co', 300), null);
});

test('a card that already carries its video is listed once', { skip: !chrome }, async () => {
  const got = await read(chat(card('co-san', '<div data-hatch-video-src="https://muse.test/a.mp4"></div><span>0:10</span>')));
  assert.deepEqual(got.media.map((m) => m.src), ['https://muse.test/a.mp4']);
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
