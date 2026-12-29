// Run with `npm test` — covers the request and result rules that don't need a
// browser. Node strips the types, so imports keep their .ts extension.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { assertDialableUrl, collectImageRefs, isBlockedAddress, loadImageRefs } from './imageRefs.ts';
import {
  isShortVideo,
  longestVideoSeconds,
  mediaKindOf,
  requestedVideoSeconds,
  selectFinalMedia,
  withOrigin,
} from './mediaResult.ts';
import { baseKind, ratioFromSize, withMediaIntent } from './modelKind.ts';
import { buildTaskPrompt, parseRedoInput, parseTaskInput, signWebhook } from './taskInput.ts';
import { normalizeProxyUrl } from './proxyFetch.ts';
import { buildLlmsTxt, buildSkillMd } from './agentSkill.ts';
import { isRetryableTaskError, pickNextFairTask } from './taskQueue.ts';
import { taskErrorCode } from './taskErrors.ts';
import { dropPreviews, MediaFetchError } from './mediaResult.ts';
import { parseAccountBatchText } from './accountBatch.ts';
import { mp3DurationSec } from './mp3.ts';
import { mediaUsage, sumMediaUsage } from './usageMedia.ts';
import { cmdMode, isCommandAllowed } from './toolBridge.ts';
import { activeLines, differences, rebuild, templateKeys, valueOf } from '../../scripts/env-merge.mjs';
import { MAX_SPEECH_TASK_CHARS, parseVoiceCommand, speechOf, buildSpeechPrompt, museSpeed, museVoice, parseSpeechOptions, speechTextError } from './speech.ts';

test('requested length reads the number after "video"', () => {
  assert.equal(requestedVideoSeconds('Tạo video 30 giây tỷ lệ 9:16: giữ 3 giây cuối'), 30);
  assert.equal(requestedVideoSeconds('Make a video of 45 seconds'), 45);
  assert.equal(requestedVideoSeconds('video 1 phút'), 60);
  assert.equal(requestedVideoSeconds('video 30s'), 30);
});

test('requested length ignores short or absent durations', () => {
  assert.equal(requestedVideoSeconds('Tạo video 8 giây'), null);
  assert.equal(requestedVideoSeconds('Tạo video con mèo'), null);
  assert.equal(requestedVideoSeconds('anything', 25), 25);
  assert.equal(requestedVideoSeconds('video 30 giây', 5), null);
});

test('a clip under 80% of the request is a segment', () => {
  assert.equal(isShortVideo(10, 30), true);
  assert.equal(isShortVideo(24, 30), false);
  assert.equal(isShortVideo(0, 30), false);
  assert.equal(isShortVideo(10, null), false);
});

test('a long job returns only the longest clip', () => {
  const segment = { src: 'a.mp4', kind: 'video' as const, durationSec: 10 };
  const merged = { src: 'b.mp4', kind: 'video' as const, durationSec: 30 };
  assert.deepEqual(selectFinalMedia([segment, merged, segment], 30), [merged]);
  assert.equal(longestVideoSeconds([segment, merged]), 30);
});

test('other media is returned untouched', () => {
  const takes = [
    { src: 'a.mp4', kind: 'video' as const, durationSec: 8 },
    { src: 'b.mp4', kind: 'video' as const, durationSec: 9 },
  ];
  assert.deepEqual(selectFinalMedia(takes, null), takes);
  const unmeasured = [{ src: 'a.mp4', kind: 'video' as const }];
  assert.deepEqual(selectFinalMedia(unmeasured, 30), unmeasured);
});

test('media kind and absolute urls', () => {
  assert.equal(mediaKindOf('/api/media/x.webp?v=1'), 'image');
  assert.equal(mediaKindOf('/api/media/x.bin', 'video'), 'video');
  assert.equal(mediaKindOf('/api/media/x.bin'), 'file');
  assert.equal(withOrigin('/api/media/x.mp4', 'http://h'), 'http://h/api/media/x.mp4');
  assert.equal(withOrigin('https://cdn/x.mp4', 'http://h'), 'https://cdn/x.mp4');
});

test('image refs come from both content shapes', () => {
  assert.deepEqual(
    collectImageRefs([
      { type: 'text', text: 'x' },
      { type: 'image_url', image_url: { url: 'a' } },
      { type: 'input_image', image_url: 'b' },
    ]),
    ['a', 'b'],
  );
  assert.deepEqual(collectImageRefs('plain text'), []);
});

test('private addresses are blocked', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) {
    assert.equal(isBlockedAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '2606:4700::1111']) {
    assert.equal(isBlockedAddress(ip), false, ip);
  }
});

test('remote callers cannot reach the local network', async () => {
  await assert.rejects(assertDialableUrl('http://127.0.0.1:1412/x', false), /Private network/);
  await assert.rejects(assertDialableUrl('file:///etc/passwd', true), /Only http/);
  await assert.rejects(loadImageRefs(['http://169.254.169.254/x.png'], false), /Private network/);
  await assertDialableUrl('http://127.0.0.1:1412/x', true);
});

test('non-image data urls are rejected, image ones pass', async () => {
  await assert.rejects(loadImageRefs(['data:text/html;base64,AA'], true), /image, video or audio data/);
  // Clone pipelines attach a source clip or voice track; the driver uploads them.
  assert.deepEqual(await loadImageRefs(['data:video/mp4;base64,AA', 'data:audio/mpeg;base64,AA'], false), ['data:video/mp4;base64,AA', 'data:audio/mpeg;base64,AA']);
  assert.deepEqual(await loadImageRefs(['data:image/png;base64,AA'], false), ['data:image/png;base64,AA']);
});

test('task input validation', () => {
  assert.equal(parseTaskInput({}).ok, false);
  assert.equal(parseTaskInput({ prompt: 'x', duration: 61 }).ok, false);
  assert.equal(parseTaskInput({ prompt: 'x', ratio: '2:1' }).ok, false);
  assert.equal(parseTaskInput({ prompt: 'x', images: [1] }).ok, false);
  const parsed = parseTaskInput({ prompt: ' x ', duration: 30 });
  assert.ok(parsed.ok);
  assert.equal(parsed.input.model, 'muse-video');
  assert.equal(parsed.input.prompt, 'x');
  assert.equal(parsed.input.newChat, true);
});

test('task prompts carry length, shape and the stitch request', () => {
  const parsed = parseTaskInput({ prompt: 'con mèo', duration: 30, ratio: '9:16' });
  assert.ok(parsed.ok);
  const prompt = buildTaskPrompt(parsed.input, 'video');
  assert.match(prompt, /^Tạo video 30 giây tỷ lệ khung hình 9:16: con mèo/);
  assert.match(prompt, /MỘT video duy nhất dài đủ 30 giây/);
  const short = parseTaskInput({ prompt: 'con mèo', duration: 8 });
  assert.ok(short.ok);
  assert.equal(buildTaskPrompt(short.input, 'video'), 'Tạo video 8 giây: con mèo');
  const image = parseTaskInput({ prompt: 'con mèo', model: 'muse-image', ratio: '1:1' });
  assert.ok(image.ok);
  assert.equal(buildTaskPrompt(image.input, 'image'), 'Tạo ảnh tỷ lệ khung hình 1:1: con mèo');
  // A combo named anything still shapes the prompt by its kind.
  const combo = parseTaskInput({ prompt: 'con mèo', model: 'video-fast', duration: 8 });
  assert.ok(combo.ok);
  assert.equal(buildTaskPrompt(combo.input, 'video'), 'Tạo video 8 giây: con mèo');
  assert.equal(buildTaskPrompt(combo.input, 'chat'), 'con mèo');
});

test('webhook signature is hex hmac-sha256', () => {
  const expected = crypto.createHmac('sha256', 'secret').update('{"a":1}').digest('hex');
  assert.equal(signWebhook('{"a":1}', 'secret'), `sha256=${expected}`);
  assert.notEqual(signWebhook('{}', 'a'), signWebhook('{}', 'b'));
});

test('model names map to the output they promise', () => {
  assert.equal(baseKind('muse-video'), 'video');
  assert.equal(baseKind('MUSE-IMAGE'), 'image');
  assert.equal(baseKind('muse-chat'), 'chat');
  assert.equal(baseKind('gpt-4o'), 'chat');
  assert.equal(baseKind(null), 'chat');
});

test('image and video requests always ask Muse for that output', () => {
  assert.equal(withMediaIntent('con mèo trên bãi cỏ', 'image'), 'Tạo ảnh: con mèo trên bãi cỏ');
  assert.equal(withMediaIntent('a cat on the grass', 'video'), 'Tạo video: a cat on the grass');
  // Prompts that already name the output are untouched.
  assert.equal(withMediaIntent('Tạo ảnh tỷ lệ 3:4: áo sơ mi', 'image'), 'Tạo ảnh tỷ lệ 3:4: áo sơ mi');
  assert.equal(withMediaIntent('product photo of a shirt', 'image'), 'product photo of a shirt');
  assert.equal(withMediaIntent('Tạo video 30 giây: biển', 'video'), 'Tạo video 30 giây: biển');
  // "hình" inside another word doesn't count, and chat is never rewritten.
  assert.equal(withMediaIntent('cấu hìnhx server', 'image'), 'Tạo ảnh: cấu hìnhx server');
  assert.equal(withMediaIntent('tạo dàn ý bài viết', 'chat'), 'tạo dàn ý bài viết');
});

test('OpenAI image sizes map to the nearest ratio', () => {
  assert.equal(ratioFromSize('1024x1024'), '1:1');
  assert.equal(ratioFromSize('1024x1792'), '9:16');
  assert.equal(ratioFromSize('1792x1024'), '16:9');
  assert.equal(ratioFromSize('1536x1024'), '3:2');
  assert.equal(ratioFromSize('auto'), null);
  assert.equal(ratioFromSize(undefined), null);
});

test('only real loopback origins count as local for keyless access', async () => {
  const { isLoopbackOrigin } = await import('./remoteDetect.ts');
  for (const ok of ['http://localhost:3000', 'http://127.0.0.1:1412', 'http://[::1]:5173', 'tauri://localhost', 'http://tauri.localhost']) {
    assert.equal(isLoopbackOrigin(ok), true, ok);
  }
  for (const bad of ['null', 'https://evil.example', 'http://[::ffff:203.0.113.5]', 'http://localhost.evil.example', 'not a url', '']) {
    assert.equal(isLoopbackOrigin(bad), false, bad);
  }
});

test('zipStream writes a valid stored ZIP that standard tools can read', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const { crc32, zipStream } = await import('./zipStream.ts');
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-test-'));
  const a = path.join(dir, 'a.txt');
  const b = path.join(dir, 'b.bin');
  fs.writeFileSync(a, 'hello zip');
  fs.writeFileSync(b, crypto.randomBytes(200_000));
  const chunks: Buffer[] = [];
  const reader = zipStream([
    { name: '01-image-a.txt', path: a },
    { name: 'missing.png', path: path.join(dir, 'nope.png') },
    { name: '02-video-b.bin', path: b },
  ]).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
  }
  const zip = path.join(dir, 'out.zip');
  fs.writeFileSync(zip, Buffer.concat(chunks));

  // Windows ships bsdtar (reads ZIP) as System32\tar.exe — the `tar` on PATH
  // may be GNU tar from Git Bash, which can't. Elsewhere, Info-ZIP.
  const out = path.join(dir, 'x');
  fs.mkdirSync(out);
  let listing: string[];
  if (process.platform === 'win32') {
    const bsdtar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    listing = execFileSync(bsdtar, ['-tf', zip], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
    execFileSync(bsdtar, ['-xf', zip, '-C', out]);
  } else {
    listing = execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
    execFileSync('unzip', ['-q', zip, '-d', out]);
  }
  assert.deepEqual(listing, ['01-image-a.txt', '02-video-b.bin']);
  assert.equal(fs.readFileSync(path.join(out, '01-image-a.txt'), 'utf8'), 'hello zip');
  assert.ok(fs.readFileSync(path.join(out, '02-video-b.bin')).equals(fs.readFileSync(b)));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('count asks Muse for several images in one message', () => {
  const ok = parseTaskInput({ prompt: 'mèo', count: 4, model: 'muse-image' });
  assert.equal(ok.ok && ok.input.count, 4);
  assert.equal(parseTaskInput({ prompt: 'x', n: 2 }).ok && (parseTaskInput({ prompt: 'x', n: 2 }) as any).input.count, 2);
  assert.equal((parseTaskInput({ prompt: 'x' }) as any).input.count, 1);
  for (const bad of [0, 5, 2.5, '3']) {
    const r = parseTaskInput({ prompt: 'x', count: bad });
    assert.equal(r.ok, false, String(bad));
  }
  assert.equal(buildTaskPrompt({ prompt: 'mèo', durationSec: null, ratio: '1:1', count: 4 }, 'image'), 'Tạo 4 ảnh khác nhau tỷ lệ khung hình 1:1: mèo');
  assert.equal(buildTaskPrompt({ prompt: 'mèo', durationSec: null, ratio: null, count: 3 }, 'image'), 'Tạo 3 ảnh khác nhau: mèo');
  assert.equal(buildTaskPrompt({ prompt: 'mèo', durationSec: null, ratio: null }, 'image'), 'mèo');
});

test('voice model names are the audio kind', () => {
  for (const m of ['muse-voice', 'muse-voice-vn', 'muse-tts', 'tts-1', 'tts-1-hd', 'gpt-4o-mini-tts']) assert.equal(baseKind(m), 'audio', m);
  assert.equal(baseKind('muse-video'), 'video');
});

test('speech prompt quotes the text and names voice, language and speed', () => {
  const vi = buildSpeechPrompt('Xin chào các bạn');
  assert.match(vi, /voice: Glad Kite/);
  assert.match(vi, /language: vi/);
  assert.match(vi, /speed: 100/);
  assert.ok(vi.endsWith('"""\nXin chào các bạn\n"""'));
  const en = buildSpeechPrompt('Hello there', { voice: 'nova', speed: 1.5 });
  assert.match(en, /voice: Aria/);
  assert.doesNotMatch(en, /language:/);
  assert.match(en, /speed: 150/);
  assert.equal(museVoice('Glad Kite', null), 'Glad Kite');
  assert.equal(museVoice(null, null), 'Helio');
  // OpenAI names keep their register, in Vietnamese when the text is.
  assert.equal(museVoice('onyx', null), 'Helio');
  assert.equal(museVoice('onyx', 'vi'), 'Kindhearted Jetty');
  assert.equal(museVoice('Nova', 'vi'), 'Glad Kite');
  assert.match(buildSpeechPrompt('Chào buổi tối', { voice: 'echo' }), /voice: Kindhearted Jetty/);
  assert.equal(museSpeed(10), 200);
  assert.equal(museSpeed(undefined), 100);
});

test('speech options and text are validated', () => {
  assert.equal(parseSpeechOptions({ speed: 5 }).ok, false);
  assert.equal(parseSpeechOptions({ speed: '1' }).ok, false);
  assert.equal(parseSpeechOptions({ language: 'Vietnamese' }).ok, false);
  assert.deepEqual(parseSpeechOptions({ voice: ' Aria ', language: 'pt_BR', speed: 0.5 }), { ok: true, voice: 'Aria', language: 'pt_BR', speed: 0.5 });
  assert.match(speechTextError('  ')!, /required/);
  assert.match(speechTextError('x'.repeat(4097))!, /4,096/);
  assert.equal(speechTextError('x'.repeat(6000), 'prompt', MAX_SPEECH_TASK_CHARS), null);
  assert.match(speechTextError('x'.repeat(6001), 'prompt', MAX_SPEECH_TASK_CHARS)!, /`prompt` is limited to 6,000/);
  assert.equal(speechTextError('ok'), null);
});

test('audio tasks carry voice settings into the Muse prompt', () => {
  const parsed = parseTaskInput({ prompt: 'Chào buổi sáng', voice: 'Helio', speed: 0.8 });
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  assert.equal(parsed.input.voice, 'Helio');
  const prompt = buildTaskPrompt(parsed.input, 'audio');
  assert.match(prompt, /voice: Helio/);
  assert.match(prompt, /speed: 80/);
  assert.equal(parseTaskInput({ prompt: 'x', speed: 9 }).ok, false);
  // A bare sentence to a voice model becomes a read-aloud request.
  assert.match(withMediaIntent('Xin chào', 'audio'), /text-to-speech/);
});

/** A silent MPEG-1 Layer III file: `frames` frames of 128 kbps, 44.1 kHz. */
function fakeMp3(frames: number, id3 = true): Uint8Array {
  const frameSize = Math.floor((144 * 128000) / 44100); // 417, no padding
  const tag = id3 ? [0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 20, ...new Array(20).fill(0)] : [];
  const out = new Uint8Array(tag.length + frames * frameSize);
  out.set(tag);
  for (let f = 0; f < frames; f++) out.set([0xff, 0xfb, 0x90, 0x00], tag.length + f * frameSize);
  return out;
}

test('mp3 duration is counted from the frames, after any ID3 tag', () => {
  // 1152 samples per frame at 44.1 kHz: 383 frames ≈ 10.0 s.
  assert.equal(mp3DurationSec(fakeMp3(383)), 10);
  assert.equal(mp3DurationSec(fakeMp3(383, false)), 10);
  assert.equal(mp3DurationSec(new Uint8Array([1, 2, 3, 4, 5])), null);
  assert.equal(mp3DurationSec(new TextEncoder().encode('<html>not audio</html>')), null);
});

test('speech prompt round-trips to the text and voice it reads', () => {
  const prompt = buildSpeechPrompt('Dòng một\nDòng "hai"', { voice: 'Zealous Harbor' });
  assert.deepEqual(speechOf(prompt), { text: 'Dòng một\nDòng "hai"', voice: 'Zealous Harbor' });
  assert.equal(speechOf('a cat on the grass'), null);
});

test('chat /voice options sit in brackets before the text', () => {
  assert.deepEqual(parseVoiceCommand(' Xin chào '), { ok: true, text: 'Xin chào', voice: null, speed: null });
  assert.deepEqual(parseVoiceCommand('[nam] [1,2x] Chào buổi sáng'), { ok: true, text: 'Chào buổi sáng', voice: 'Kindhearted Jetty', speed: 1.2 });
  assert.deepEqual(parseVoiceCommand('[nữ] Good morning'), { ok: true, text: 'Good morning', voice: 'Aria', speed: null });
  assert.deepEqual(parseVoiceCommand('[Warm Pebble] Hi'), { ok: true, text: 'Hi', voice: 'Warm Pebble', speed: null });
  // A sentence starting with a name or a number is just text.
  assert.equal((parseVoiceCommand('Nam đi học 2x mỗi tuần') as any).voice, null);
  assert.equal(parseVoiceCommand('[9x] hi').ok, false);
  assert.deepEqual(parseVoiceCommand('[nam]'), { ok: true, text: '', voice: 'Helio', speed: null });
});

test('usage counts reference images in and media out by kind', () => {
  assert.deepEqual(
    mediaUsage(2, {
      media: [],
      mediaInfo: [
        { url: '/api/media/a.webp', kind: 'image', duration_sec: null },
        { url: '/api/media/b.webp', kind: 'image', duration_sec: null },
        { url: '/api/media/c.mp4', kind: 'video', duration_sec: 29.6 },
        { url: '/api/media/d.mp3', kind: 'audio', duration_sec: 4 },
      ],
    }),
    { imagesIn: 2, imagesOut: 2, videosOut: 1, videoSec: 30, audioOut: 1 },
  );
});

test('usage media falls back to file extensions and omits zeros', () => {
  assert.deepEqual(mediaUsage(0, { media: ['/api/media/x.png', '/api/media/y.mp4'] }), { imagesOut: 1, videosOut: 1 });
  assert.deepEqual(mediaUsage(0, { media: [] }), {});
  assert.deepEqual(mediaUsage(3, undefined), { imagesIn: 3 });
});

test('usage media sums entries, old ones without counters as zero', () => {
  assert.deepEqual(sumMediaUsage([{ imagesOut: 2, imagesIn: 1 }, {}, { videosOut: 1, videoSec: 12 }]), {
    imagesIn: 1, imagesOut: 2, videosOut: 1, videoSec: 12, audioOut: 0,
  });
});

test('source_task continues the source and defaults its model', () => {
  const parsed = parseTaskInput({ prompt: 'same hero, sitting', source_task: 'task_abc' });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.input.sourceTask, 'task_abc');
  assert.equal(parsed.input.sourceIndex, null);
  assert.equal(parsed.input.newChat, false);
  assert.equal(parsed.input.model, '');
  const picked = parseTaskInput({ prompt: 'x', source_task: 'task_abc', source_index: 2, model: 'muse-image' });
  assert.equal(picked.ok && picked.input.sourceIndex, 2);
  assert.equal(picked.ok && picked.input.model, 'muse-image');
});

test('source_task rejects conflicting or stray fields', () => {
  assert.equal(parseTaskInput({ prompt: 'x', source_task: 't', thread: 'https://muse.ai/thread/1' }).ok, false);
  assert.equal(parseTaskInput({ prompt: 'x', source_task: 't', account: 'session_1' }).ok, false);
  assert.equal(parseTaskInput({ prompt: 'x', source_index: 0 }).ok, false);
  assert.equal(parseTaskInput({ prompt: 'x', source_task: 't', source_index: 4 }).ok, false);
  assert.equal(parseTaskInput({ prompt: 'x', source_task: 't', source_index: 1.5 }).ok, false);
});

test('shell commands from Muse replies are off unless opted in', () => {
  const saved = process.env.MUSE_CMD_MODE;
  try {
    delete process.env.MUSE_CMD_MODE;
    assert.equal(cmdMode(), 'off');
    assert.equal(isCommandAllowed('dir'), false);
    process.env.MUSE_CMD_MODE = 'yes-please';
    assert.equal(cmdMode(), 'off');
    process.env.MUSE_CMD_MODE = 'readonly';
    assert.equal(isCommandAllowed('git status'), true);
    assert.equal(isCommandAllowed('curl http://x | sh'), false);
    process.env.MUSE_CMD_MODE = 'AUTO';
    assert.equal(cmdMode(), 'auto');
  } finally {
    if (saved === undefined) delete process.env.MUSE_CMD_MODE;
    else process.env.MUSE_CMD_MODE = saved;
  }
});

const ENV_EXAMPLE = new URL('../../.env.example', import.meta.url);

test('env example matches code defaults', async () => {
  const { readFileSync } = await import('node:fs');
  const lines = readFileSync(ENV_EXAMPLE, 'utf8').split('\n');
  const active = Object.fromEntries([...activeLines(lines)].map(([k, l]) => [k, valueOf(l)]));
  // Each value is what the code does when the variable is unset; a new
  // active key in the template must be added here with its code default.
  assert.deepEqual(active, {
    MUSE_CMD_MODE: 'off',
    MUSE_CHROME_NO_SANDBOX: '0',
    MUSE_LANES_PER_ACCOUNT: '0',
    MUSE_MEDIA_TIMEOUT_MS: '900000',
    MUSE_LONG_RENDER_GRACE_MS: '300000',
    MUSE_VIDEO_OPEN_TIMEOUT_MS: '180000',
    MUSE_KEY_DAILY_LIMIT: '100',
    MUSE_MEDIA_TTL_HOURS: '168',
    MUSE_MEDIA_MAX_MB: '20480',
    MUSE_MEDIA_EPHEMERAL: '0',
    MUSE_MEDIA_GRACE_MIN: '60',
  });
});

test('env example lists every MUSE_* variable the code reads', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const files = [join(root, 'server.cjs')];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx|mjs|cjs)$/.test(e.name) && !e.name.includes('.test.')) files.push(p);
    }
  };
  walk(join(root, 'src'));
  const read = new Set<string>();
  for (const f of files) for (const m of readFileSync(f, 'utf8').matchAll(/process\.env\.(MUSE_[A-Z0-9_]+)/g)) read.add(m[1]);
  const listed = new Set(templateKeys(readFileSync(ENV_EXAMPLE, 'utf8').split('\n')));
  assert.deepEqual([...read].filter((k) => !listed.has(k)).sort(), []);
});

test('env merge keeps values, adds new keys, groups extras', () => {
  const example = ['# A', '# Giá trị: off | auto', 'MODE=off', 'N=5', '# OPT=x'];
  const { lines, report } = rebuild(['MODE=auto', 'OPT=mine', 'OLD=1', '# stale comment'], example);
  assert.deepEqual(lines.slice(0, 5), ['# A', '# Giá trị: off | auto', 'MODE=auto', 'N=5', 'OPT=mine']);
  assert.deepEqual(lines.slice(-1), ['OLD=1']);
  assert.deepEqual(report.kept, ['MODE']);
  assert.deepEqual(report.added, ['N']);
  assert.deepEqual(report.enabledOptional, ['OPT']);
  assert.deepEqual(report.extra, ['OLD']);
  assert.deepEqual(differences(['MODE=auto', 'N=7'], example), [['MODE', 'off', 'auto'], ['N', null, null]]);
});

test('env merge --set checks the template type and refuses secrets', () => {
  const example = ['# Giá trị: off | readonly | auto', 'MUSE_CMD_MODE=off', 'N=5', 'FLAG=true', 'API_TOKEN=x'];
  const set = (k: string, v: string) => rebuild([], example, { setValues: new Map([[k, v]]) });
  assert.equal(set('MUSE_CMD_MODE', 'readonly').lines[1], 'MUSE_CMD_MODE=readonly');
  assert.throws(() => set('MUSE_CMD_MODE', 'yes'), /off \| readonly \| auto/);
  assert.equal(set('N', '9').lines[2], 'N=9');
  assert.throws(() => set('N', 'abc'), /cùng loại/);
  assert.throws(() => set('FLAG', '7'), /cùng loại/);
  assert.throws(() => set('API_TOKEN', 'y'), /bí mật/);
  assert.throws(() => set('NOPE', '1'), /không có trong/);
});

test('normalizeProxyUrl accepts http/https/socks5 and rejects invalid schemes', () => {
  assert.equal(normalizeProxyUrl(''), null);
  assert.equal(normalizeProxyUrl('127.0.0.1:8888'), 'http://127.0.0.1:8888/');
  assert.equal(normalizeProxyUrl('socks5://u:p@1.2.3.4:1080'), 'socks5://u:p@1.2.3.4:1080');
  assert.throws(() => normalizeProxyUrl('ftp://1.2.3.4:21'), /không hỗ trợ/);
});

test('task input supports aspect_ratio, image_url, first_frame, and named reference_images', () => {
  const one = parseTaskInput({
    prompt: 'A cat jumping',
    duration: 10,
    aspect_ratio: '9:16',
    image_url: 'https://example.com/cat.jpg',
    first_frame: true,
  });
  assert.equal(one.ok, true);
  if (!one.ok) return;
  assert.equal(one.input.ratio, '9:16');
  assert.deepEqual(one.input.images, ['https://example.com/cat.jpg']);
  assert.equal(one.input.firstFrame, true);
  assert.match(buildTaskPrompt(one.input, 'video'), /khung hình đầu tiên/);

  const multi = parseTaskInput({
    prompt: '@meo riding @xe',
    reference_images: [
      { url: 'https://example.com/cat.jpg', name: 'meo' },
      { url: 'https://example.com/bike.jpg', name: 'xe' },
    ],
  });
  assert.equal(multi.ok, true);
  if (!multi.ok) return;
  assert.deepEqual(multi.input.imageNames, ['meo', 'xe']);
  assert.match(buildTaskPrompt(multi.input, 'video'), /@meo.*@xe/);

  // Reject duplicate names and invalid characters
  assert.equal(
    parseTaskInput({
      prompt: 'test',
      reference_images: [
        { url: 'https://example.com/a.jpg', name: 'Meo' },
        { url: 'https://example.com/b.jpg', name: 'meo' },
      ],
    }).ok,
    false,
  );
  assert.equal(
    parseTaskInput({
      prompt: 'test',
      reference_images: [{ url: 'https://example.com/a.jpg', name: 'mèo con' }],
    }).ok,
    false,
  );
});

test('agent skill and llms.txt render origin and combos cleanly', () => {
  const md = buildSkillMd('https://pool.example.com/v1/', [{ name: 'video-us', kind: 'video' }]);
  assert.match(md, /https:\/\/pool\.example\.com\/v1/);
  assert.match(md, /video-us/);
  assert.match(md, /MUSE_GATEWAY_KEY/);
  const llms = buildLlmsTxt('https://pool.example.com', [{ name: 'video-us', kind: 'video' }]);
  assert.match(llms, /https:\/\/pool\.example\.com\/SKILL\.md/);
  assert.match(llms, /\/v1\/uploads/);
  assert.match(llms, /\/v1\/status/);
  // Ví dụ JSON về nhiều cảnh trong tài liệu phải là request gateway nhận thật.
  const examples = [...md.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => JSON.parse(m[1]));
  const film = parseTaskInput(examples.find((e) => e.scenes));
  assert.equal(film.ok && film.input.scenes?.length, 3);
  assert.equal(parseRedoInput(examples.find((e) => e.redo_scene)).ok, true);
  assert.match(llms, /redo_scene/);
});

test('fair queue alternates between owners and honors per-key maxConcurrent', () => {
  const queued = [
    { id: 'a1', owner: 'machine-A', createdAt: 100 },
    { id: 'a2', owner: 'machine-A', createdAt: 101 },
    { id: 'b1', owner: 'machine-B', createdAt: 102 },
  ];
  const running = new Map<string, number>();
  const limits = (owner: string) => (owner === 'machine-A' ? 1 : 2);

  // First pick: oldest task (machine-A)
  const p1 = pickNextFairTask(queued, running, limits, null);
  assert.equal(p1?.task.id, 'a1');
  running.set('machine-A', 1);

  // Second pick: machine-A hit cap=1, so machine-B gets picked even though a2 is older
  const remaining = queued.filter((t) => t.id !== 'a1');
  const p2 = pickNextFairTask(remaining, running, limits, p1!.nextLastOwner);
  assert.equal(p2?.task.id, 'b1');

  // Third pick: machine-A still at cap=1 and no other owner left -> null
  const remaining2 = remaining.filter((t) => t.id !== 'b1');
  assert.equal(pickNextFairTask(remaining2, running, limits, p2!.nextLastOwner), null);
});

test('isRetryableTaskError retries infra/proxy errors but never policy or geo-block', () => {
  assert.equal(isRetryableTaskError('Navigation timeout of 30000 ms exceeded'), true);
  assert.equal(isRetryableTaskError('net::ERR_PROXY_CONNECTION_FAILED'), true);
  assert.equal(isRetryableTaskError('Muse returned no media'), true);
  assert.equal(isRetryableTaskError('Content violates safety policy'), false);
  assert.equal(isRetryableTaskError('Video generation is not available in your region'), false);
  assert.equal(isRetryableTaskError('Bị chặn vùng (geo-block)'), false);
});

test('mã lỗi chỉ gán khi câu lỗi nói rõ', () => {
  const cases: [string, string][] = [
    ['Muse returned no media: mình chưa làm được', 'no_media'],
    ['Muse returned no media: this violates our content policy', 'content_blocked'],
    ['Video generation is not available in your region', 'geo_blocked'],
    ['Không có tài khoản Muse nào khả dụng.', 'no_account'],
    ['Navigation timeout of 30000 ms exceeded', 'timeout'],
    ['Prompt rỗng.', 'invalid_input'],
    [new MediaFetchError(null).message, 'media_fetch_failed'],
    ['net::ERR_PROXY_CONNECTION_FAILED', 'internal'],
  ];
  for (const [message, code] of cases) assert.equal(taskErrorCode(message), code, message);
});

test('không lấy được file thì không tự tạo lại', () => {
  assert.equal(isRetryableTaskError(new MediaFetchError(null).message), false);
});

test('bản xem trước ngắn bị bỏ khi đã có clip đủ dài', () => {
  const preview = { src: 'blob:a', kind: 'video' as const, durationSec: 5 };
  const final = { src: 'blob:b', kind: 'video' as const, durationSec: 8 };
  assert.deepEqual(dropPreviews([preview, final], 8), [final]);
  assert.deepEqual(dropPreviews([preview], 8), [preview]);
  assert.deepEqual(dropPreviews([preview, final], null), [preview, final]);
});

test('parseAccountBatchText parses pipe-delimited email|pass|invite|cookie and raw cookies', () => {
  const input = [
    '# comment line',
    'user1@example.com|pass123|INV1|datr=a; hatch_sess=sess_one; foo=1',
    'user2@example.com|pass456|INV2|hatch_sess=sess_two',
    'user1-dup@example.com|x|y|hatch_sess=sess_one',
    'hatch_sess=sess_three; datr=b',
  ].join('\n');
  const parsed = parseAccountBatchText(input);
  assert.deepEqual(parsed, [
    { name: 'user1@example.com', cookies: 'datr=a; hatch_sess=sess_one; foo=1' },
    { name: 'user2@example.com', cookies: 'hatch_sess=sess_two' },
    { name: null, cookies: 'hatch_sess=sess_three; datr=b' },
  ]);
});
