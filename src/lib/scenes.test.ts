// Video nhiều cảnh, chạy trọn từ request tới file ghép. "Muse" là hàm giả dựng
// clip bằng ffmpeg; không trình duyệt, không tài khoản, không ra mạng.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-scenes-'));
process.env.MUSE_DATA_DIR = root;
const MEDIA = path.join(root, 'data/media');
const TASKS = path.join(root, 'data/tasks.json');
fs.mkdirSync(MEDIA, { recursive: true });

const { NextRequest } = await import('next/server');
const { musePool } = await import('./musePool.ts');
const { TaskService, taskService } = await import('./tasks.ts');
const { apiKeyService } = await import('./apiKeys.ts');
const { usageToday } = await import('./keyQuota.ts');
const { sweepMediaDir } = await import('./mediaStore.ts');
const { buildScenePrompt, parseTaskInput } = await import('./taskInput.ts');
const { layout, levelGains, mixAudio, scanClip, probeClip, formatOf, frameDiff, similarity } = await import('./videoStitch.ts');
const { scenesToRedo } = await import('./sceneRunner.ts');
const tasksRoute = await import('../app/v1/tasks/route.ts');
const taskRoute = await import('../app/v1/tasks/[id]/route.ts');
const sceneContent = await import('../app/v1/tasks/[id]/scenes/[n]/content/route.ts');

const skip = spawnSync('ffmpeg', ['-version']).status !== 0 && 'cần ffmpeg';
const keyA = apiKeyService.create('may-a').key;
const keyB = apiKeyService.create('may-b').key;

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
  setImmediate(() => process.exit()); // pool giữ các hẹn giờ
});

// ------------------------------------------------------------- Muse giả

interface Call { prompt: string; images: string[]; durationSec: number; signal: AbortSignal; idem: string }
type Reply = (call: Call, n: number) => Promise<any> | any;
let calls: Call[] = [];
let reply: Reply;
let clipNo = 0;
let running = 0;
let mostRunning = 0;

const ffmpeg = (...args: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-y', '-threads', '2', ...args]);

interface ClipOptions { from?: string | null; look?: string; sec?: number; audio?: boolean; size?: string; fps?: number; tint?: string }
/** Một clip mp4 trong kho media; `from` = data: URL làm khung đầu. */
function clip({ from = null, look = 'testsrc2', sec = 4, audio = true, size = '360x640', fps = 24, tint = '' }: ClipOptions = {}) {
  const name = `clip-${++clipNo}.mp4`;
  const input: string[] = [];
  if (from) {
    const png = path.join(root, `from-${clipNo}.png`);
    fs.writeFileSync(png, Buffer.from(from.split(',')[1], 'base64'));
    input.push('-loop', '1', '-r', String(fps), '-i', png);
  } else input.push('-f', 'lavfi', '-i', `${look}=s=${size}:r=${fps}`);
  if (audio) input.push('-f', 'lavfi', '-i', `sine=f=${300 + clipNo * 50}:r=48000`);
  ffmpeg(
    ...input, '-t', String(sec),
    '-vf', `${from ? `scroll=horizontal=0.01,scale=${size.replace('x', ':')},` : ''}${tint ? `${tint},` : ''}format=yuv420p`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', ...(audio ? ['-c:a', 'aac'] : []),
    path.join(MEDIA, name),
  );
  return { text: 'xong', media: [`/api/media/${name}`], mediaInfo: [{ url: `/api/media/${name}`, kind: 'video', duration_sec: sec }], accountId: 'acc' };
}
/** Muse ngoan: có khung đầu thì bắt đầu đúng từ khung đó. */
const follow: Reply = (call) => clip({ from: /KHUNG HÌNH ĐẦU TIÊN/.test(call.prompt) ? call.images[0] : null });

(musePool as any).chat = async (call: Call) => {
  calls.push(call);
  mostRunning = Math.max(mostRunning, ++running);
  try {
    return await reply(call, calls.length);
  } finally {
    running--;
  }
};
beforeEach(() => {
  calls = [];
  reply = follow;
  mostRunning = 0;
});

// ---------------------------------------------------------------- tiện ích

const post = async (body: any, { key = keyA, idem = '' } = {}) => {
  const res = await tasksRoute.POST(
    new NextRequest('http://127.0.0.1:1412/v1/tasks', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(idem ? { 'idempotency-key': idem } : {}) },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, body: (await res.json()) as any };
};
const as = (key: string) => new NextRequest('http://127.0.0.1:1412/', { headers: { authorization: `Bearer ${key}` } });
const view = async (id: string) => (await (await taskRoute.GET(as(keyA), { params: Promise.resolve({ id }) })).json()) as any;
const download = (id: string, n: number | string, key = keyA) =>
  sceneContent.GET(as(key), { params: Promise.resolve({ id, n: String(n) }) });
const until = async (check: () => any, ms = 60_000) => {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('quá lâu');
};
const isDone = (task: any) => ['succeeded', 'failed', 'cancelled'].includes(task.status);
const finished = (id: string) => until(async () => {
  const task = await view(id);
  return isDone(task) && task;
});
const fileOf = (url: string) => path.join(MEDIA, path.basename(url));
const make = async (body: any) => {
  const created = await post(body);
  assert.equal(created.status, 202, JSON.stringify(created.body));
  return finished(created.body.id);
};
const streams = (file: string) => {
  const out = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_packets', '-show_entries', 'stream=codec_type,codec_name,pix_fmt,width,height,nb_read_packets,duration,sample_rate', '-of', 'json', file]).toString()).streams;
  return { video: out.find((s: any) => s.codec_type === 'video'), audio: out.find((s: any) => s.codec_type === 'audio') };
};
const scene = (prompt: string, more: any = {}) => ({ prompt, duration: 4, ...more });
const PIXEL = `data:image/png;base64,${skip ? 'AAAA' : ffmpeg('-f', 'lavfi', '-i', 'mandelbrot=s=360x640', '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', '-').toString('base64')}`;

// -------------------------------------------------------------- phần thuần

test('scenes: kiểm dữ liệu vào', () => {
  const bad = (body: any, pattern: RegExp) => {
    const got = parseTaskInput(body);
    assert.equal(got.ok, false, JSON.stringify(body).slice(0, 200));
    if (got.ok === false) assert.match(got.message, pattern);
  };
  bad({ scenes: [] }, /1–8 cảnh/);
  bad({ scenes: Array(9).fill(scene('a')) }, /1–8 cảnh/);
  bad({ scenes: [scene('a', { duration: 3 })] }, /gộp cảnh/i);
  bad({ scenes: [scene('a', { duration: 16 })] }, /tách thành nhiều cảnh/);
  bad({ scenes: [{ prompt: 'a' }] }, /scenes\[0\]\.duration/);
  bad({ scenes: [scene('a'), scene('b', { image_url: PIXEL, first_frame: true })] }, /"continue".*khung cuối của cảnh trước/);
  bad({ scenes: [scene('a', { first_frame: true })] }, /cần `scenes\[0\]\.image_url`/);
  bad({ scenes: [scene('a', { reference_names: ['ai'] })], reference_images: [{ url: PIXEL, name: 'meo' }] }, /không có ảnh tên "ai"/);
  bad({ scenes: [scene('a')], first_frame: true, reference_images: [PIXEL] }, /first_frame/);
  bad({ scenes: [scene('a')], duration: 20 }, /ở từng cảnh/);
  const ok = parseTaskInput({
    prompt: 'chung',
    images: [PIXEL],
    reference_images: [{ url: PIXEL, name: 'meo' }, { url: PIXEL, name: 'xe' }],
    scenes: [
      scene('a'),
      scene('b', { reference_names: ['@Xe'] }),
      scene('c', { transition: 'cut', image_url: PIXEL, first_frame: true, reference_names: [] }),
    ],
  });
  assert.equal(ok.ok, true);
  if (!ok.ok) return;
  assert.deepEqual(ok.input.scenes!.map((s) => [s.transition, s.images, s.firstFrame]), [
    ['cut', [0, 1, 2], null],
    ['continue', [2], null],
    ['cut', [1, 2], 3],
  ]);
  assert.equal(ok.input.durationSec, 12);
  const sent = (prompt: string) =>
    buildScenePrompt({ common: '', prompt, durationSec: 4, ratio: null, roles: [], names: [], backgroundMusic: false });
  assert.match(sent('mèo chạy'), /: mèo chạy\. Âm thanh/);
  assert.match(sent('Mèo chạy!'), /: Mèo chạy! Âm thanh/);
});

test('làm lại một cảnh kéo theo các cảnh nối tiếp tới chỗ cut', () => {
  const s = (transition: 'cut' | 'continue', usable = true) => ({ transition, usable });
  const film = [s('cut'), s('continue'), s('continue'), s('cut'), s('continue')];
  assert.deepEqual(scenesToRedo(film, 1), [1, 2]);
  assert.deepEqual(scenesToRedo(film, 3), [3, 4]);
  assert.deepEqual(scenesToRedo(film, 2), [2]);
  assert.deepEqual(scenesToRedo([s('cut'), s('continue', false), s('continue'), s('cut')], null), [1, 2]);
  assert.deepEqual(scenesToRedo(film, null), []);
});

test('tiếng đặt đúng mẫu qua nhiều chỗ nối, không trôi dần', () => {
  // Mỗi clip 100 khung có một xung ở khung 50; đoạn dùng bắt đầu từ khung 1.
  const fps = '24/1';
  const pcm = Array.from({ length: 8 }, () => {
    const samples = new Float32Array(100 * 2000 * 2);
    samples[50 * 2000 * 2] = 1;
    return samples;
  });
  const placed = layout(pcm.map((_, i) => ({ file: '', inFrame: i ? 1 : 0, outFrame: 95, color: null, dissolve: i === 4 })), fps);
  const mixed = mixAudio(placed, pcm, fps);
  const last = placed.at(-1)!;
  assert.equal(mixed.length / 2, (last.start + 94) * 2000);
  placed.forEach((p) => assert.equal(mixed[(p.start + 50 - p.inFrame) * 2000 * 2], 1));
});

test('cân mức tiếng giữa các cảnh, không vượt đỉnh, không khuếch đại khoảng lặng', () => {
  const tone = (rmsDb: number, pause = false) =>
    Float32Array.from({ length: 48_000 * 4 }, (_, i) => (pause && i >= 115_200 ? 0 : 10 ** (rmsDb / 20) * Math.SQRT2 * Math.sin((i >> 1) * 0.05)));
  const dB = (gains: number[]) => gains.map((gain) => Math.round(20 * Math.log10(gain) * 10) / 10);
  assert.deepEqual(dB(levelGains([tone(-26), tone(-36)])), [0, 10]);
  assert.deepEqual(dB(levelGains([tone(-26), tone(-36, true)])), [0, 10]); // quãng nghỉ không tính là nhỏ tiếng
  assert.deepEqual(dB(levelGains([tone(-20), new Float32Array(1000), tone(-75)])), [0, 0, 0]);
  // Kém tới 24 dB: kéo lên 12, hạ cảnh to 6.
  assert.deepEqual(dB(levelGains([tone(-16), tone(-40)])), [-6, 12]);
  // Cảnh nhỏ mà có đỉnh cao thì không kéo lên được, cảnh kia hạ xuống.
  const clicky = tone(-24);
  clicky[100] = 0.9;
  assert.deepEqual(dB(levelGains([tone(-20), clicky])), [-4, 0]);
});

// ----------------------------------------------------------- trọn đường ống

test('ba cảnh nối tiếp ra một video liền mạch', { skip }, async () => {
  const task = await make({
    prompt: 'Phong cách điện ảnh',
    aspect_ratio: '9:16',
    reference_images: [{ url: PIXEL, name: 'meo' }],
    scenes: [scene('@meo chạy'), scene('@meo nhảy'), scene('@meo ngủ')],
  });
  assert.equal(task.status, 'succeeded', task.error);
  assert.deepEqual(task.scenes.map((s: any) => [s.index, s.status, s.attempts, s.join?.kind ?? null]), [
    [0, 'succeeded', 1, null],
    [1, 'succeeded', 1, 'seamless'],
    [2, 'succeeded', 1, 'seamless'],
  ]);
  assert.ok(task.scenes[1].join.similarity > 0.95);
  assert.equal(mostRunning, 1);
  // Lời nhắc: phần chung ở mọi cảnh, vai trò ảnh rõ ràng, dặn không nhạc nền.
  assert.deepEqual(calls.map((c) => c.images.length), [1, 2, 2]);
  assert.doesNotMatch(calls[0].prompt, /KHUNG HÌNH ĐẦU TIÊN/);
  for (const call of calls) assert.match(call.prompt, /Tạo video 4 giây tỷ lệ khung hình 9:16: Phong cách điện ảnh[\s\S]*KHÔNG có nhạc nền/);
  assert.match(calls[1].prompt, /ảnh 1 là KHUNG HÌNH ĐẦU TIÊN[\s\S]*ảnh 2 \(@meo\)/);

  const file = fileOf(task.url);
  const { video, audio } = streams(file);
  assert.deepEqual([video.codec_name, video.pix_fmt, video.width, video.height, audio.codec_name, audio.sample_rate], ['h264', 'yuv420p', 360, 640, 'aac', '48000']);
  assert.ok(Math.abs(Number(video.duration) - Number(audio.duration)) < 1 / 24);
  assert.ok(Math.abs(task.duration_sec - Number(video.duration)) < 0.01);
  // Các mốc cảnh phủ kín video, không hở, không chồng.
  assert.equal(task.scenes[0].start_sec, 0);
  assert.equal(task.scenes[0].end_sec, task.scenes[1].start_sec);
  assert.equal(task.scenes[2].end_sec, task.duration_sec);
  // moov đứng trước mdat (faststart).
  const bytes = fs.readFileSync(file);
  assert.ok(bytes.indexOf('moov') < bytes.indexOf('mdat'));
  // Quanh chỗ nối: khung nào cũng khác khung trước (không trùng) và không nhảy hình.
  const joint = Math.round(task.scenes[1].start_sec * 24);
  const around = path.join(root, 'around.mp4');
  ffmpeg('-i', file, '-vf', `trim=start_frame=${joint - 3}:end_frame=${joint + 4},setpts=PTS-STARTPTS`, '-an', '-qp', '0', around);
  const info = await probeClip(around);
  const { head: frames } = await scanClip(around, info, formatOf(info));
  frames.slice(1).forEach((frame, i) => {
    assert.ok(frameDiff(frames[i], frame) > 0.5, `khung ${i + 1} trùng khung trước`);
    assert.ok(similarity(frames[i], frame) > 0.5, `khung ${i + 1} nhảy hình`);
  });
});

test('cảnh cut dùng khung đầu riêng; clip khác cỡ, khác fps, thiếu tiếng vẫn ghép được', { skip }, async () => {
  reply = (call, n) => (n === 2 ? clip({ look: 'mandelbrot', audio: false, size: '480x360', fps: 30 }) : follow(call, n));
  const task = await make({
    background_music: true,
    reference_images: [{ url: PIXEL, name: 'meo' }, { url: PIXEL, name: 'xe' }],
    scenes: [
      scene('a', { reference_names: ['meo'] }),
      scene('b', { transition: 'cut', image_url: PIXEL, first_frame: true, reference_names: ['xe'] }),
      scene('c', { transition: 'cut' }),
    ],
  });
  assert.equal(task.status, 'succeeded', task.error);
  assert.deepEqual(task.scenes.map((s: any) => s.join?.kind ?? null), [null, 'cut', 'cut']);
  assert.deepEqual(calls.map((c) => c.images.length), [1, 2, 2]);
  assert.match(calls[1].prompt, /ảnh 1 là KHUNG HÌNH ĐẦU TIÊN[\s\S]*ảnh 2 \(@xe\)/);
  assert.doesNotMatch(calls[0].prompt, /nhạc nền/);
  assert.match(task.scenes[1].note, /480x360/);
  const { video, audio } = streams(fileOf(task.url));
  assert.deepEqual([video.width, video.height, Number(video.nb_read_packets)], [360, 640, 288]);
  assert.ok(Math.abs(Number(video.duration) - Number(audio.duration)) < 1 / 24);
  // Đoạn không tiếng là im lặng thật; đoạn sau vẫn có tiếng.
  const loudness = (from: number) =>
    Number(spawnSync('ffmpeg', ['-ss', String(from), '-t', '2', '-i', fileOf(task.url), '-af', 'volumedetect', '-vn', '-f', 'null', '-']).stderr.toString().match(/mean_volume: (-?[\d.]+)/)![1]);
  assert.ok(loudness(5) < -80);
  assert.ok(loudness(9) > -40);
});

test('Muse không theo khung đầu: làm lại đúng một lần, rồi chuyển cảnh mờ và nói rõ', { skip }, async () => {
  reply = (call, n) => (n === 1 ? follow(call, n) : clip({ look: 'mandelbrot' }));
  const task = await make({ scenes: [scene('a'), scene('b')] });
  assert.equal(task.status, 'succeeded', task.error);
  assert.equal(calls.length, 3);
  assert.deepEqual([task.scenes[1].attempts, task.scenes[1].join.kind], [2, 'dissolve']);
  assert.ok(task.scenes[1].join.similarity < 0.7);
  assert.ok(task.scenes[1].start_sec < task.scenes[0].end_sec); // hai cảnh chồng nhau lúc chuyển
  // Lượt không dùng tới bị xoá, không để rác.
  assert.equal([clipNo - 1, clipNo].filter((n) => fs.existsSync(path.join(MEDIA, `clip-${n}.mp4`))).length, 1);

  // Lượt làm lại khớp, chỉ lệch màu nhẹ: nối cứng có chỉnh màu.
  calls = [];
  reply = (call, n) =>
    n === 1 ? follow(call, n) : n === 2 ? clip({ look: 'mandelbrot' }) : clip({ from: call.images[0], tint: 'eq=brightness=0.03:saturation=1.05' });
  const second = await make({ scenes: [scene('a'), scene('b')] });
  assert.deepEqual([second.scenes[1].attempts, second.scenes[1].join.kind], [2, 'color_matched']);
});

test('một cảnh lỗi hạ tầng thì chỉ cảnh đó thử lại', { skip }, async () => {
  reply = (call, n) => {
    if (n === 2) throw new Error('net::ERR_PROXY_CONNECTION_FAILED');
    return follow(call, n);
  };
  const task = await make({ scenes: [scene('a'), scene('b')] });
  assert.equal(task.status, 'succeeded', task.error);
  assert.deepEqual([calls.length, task.scenes.map((s: any) => s.attempts)], [3, [1, 2]]);
  assert.equal(new Set(calls.map((c) => c.idem)).size, 3);
});

test('Muse bỏ kẹt một lượt: cảnh đó được thử lại dù lời Muse có chữ dễ nhầm là từ chối', { skip }, async () => {
  reply = (call, n) => (n === 1 ? { text: 'Đang tạo video theo nội dung bạn tả', media: [], stalled: true, accountId: 'acc' } : follow(call, n));
  const task = await make({ scenes: [scene('a')] });
  assert.deepEqual([task.status, task.scenes[0].attempts], ['succeeded', 2]);
});

test('hỏng hẳn: nói rõ cảnh nào, cảnh xong vẫn tải được, làm nốt không tạo lại cảnh cũ', { skip }, async () => {
  reply = (call, n) => {
    if (n === 2) throw new Error('Muse returned no media: this violates our content policy');
    return follow(call, n);
  };
  const task = await make({ reference_images: [PIXEL], scenes: [scene('a'), scene('b'), scene('c')] });
  assert.deepEqual([task.status, task.error_code], ['failed', 'content_blocked']);
  assert.match(task.error, /Cảnh 2\/3 \(index 1\) hỏng: .*content policy/);
  assert.deepEqual(task.scenes.map((s: any) => [s.status, s.error_code]), [['succeeded', null], ['failed', 'content_blocked'], ['cancelled', null]]);
  assert.equal((await download(task.id, 0)).status, 200);
  assert.equal((await download(task.id, 1)).status, 409);
  assert.equal((await download(task.id, 7)).status, 404);
  assert.equal((await download(task.id, 0, keyB)).status, 404); // khoá khác không thấy việc này

  calls = [];
  reply = follow;
  const plan = await post({ source_task: task.id, redo_scene: { index: 1 }, dry_run: true });
  assert.deepEqual([plan.status, plan.body.redo_scenes, plan.body.keep_scenes], [200, [1, 2], [0]]);
  assert.equal(calls.length, 0);
  const fixed = await make({ source_task: task.id, redo_scene: { index: 1, prompt: 'lời nhắc mới' } });
  assert.equal(fixed.status, 'succeeded', fixed.error);
  assert.deepEqual([calls.length, fixed.scenes.map((s: any) => s.attempts), fixed.source_task], [2, [0, 1, 1], task.id]);
  assert.match(calls[0].prompt, /lời nhắc mới/);
  assert.equal(calls[0].images.length, 2); // ảnh cầu nối + ảnh nhân vật của việc gốc
});

test('làm lại một cảnh: giữ cảnh khác, việc gốc không đổi và xoá được riêng', { skip }, async () => {
  const task = await make({ scenes: [scene('a'), scene('b'), scene('c', { transition: 'cut' })] });
  const before = JSON.stringify(await view(task.id));
  calls = [];
  const next = await make({ source_task: task.id, redo_scene: { index: 0, duration: 5 } });
  assert.equal(next.status, 'succeeded', next.error);
  assert.equal(calls.length, 2);
  assert.deepEqual(next.scenes.map((s: any) => [s.attempts, s.requested_duration_sec]), [[1, 5], [1, 4], [0, 4]]);
  assert.equal(JSON.stringify(await view(task.id)), before);
  taskService.remove([task.id]);
  assert.equal((await download(next.id, 2)).status, 200);

  const refused: [any, RegExp][] = [
    [{ source_task: 'task_khong_co', redo_scene: { index: 0 } }, /Không có việc/],
    [{ source_task: next.id, redo_scene: { index: 5 } }, /có 3 cảnh/],
    [{ source_task: next.id, redo_scene: { index: 0 }, ratio: '1:1' }, /bỏ `ratio`/],
    [{ prompt: 'x', dry_run: true }, /dry_run/],
  ];
  for (const [body, pattern] of refused) {
    const got = await post(body);
    assert.equal(got.status, 400);
    assert.match(got.body.error.message, pattern);
  }
  assert.equal((await post({ source_task: next.id, redo_scene: { index: 0 } }, { key: keyB })).status, 400);
});

test('lượt trong ngày: mỗi cảnh một clip, cảnh chưa dựng được trả lại, làm lại chỉ tính cảnh phải làm', { skip }, async () => {
  const record = apiKeyService.create('may-c');
  const { key, id } = record;
  apiKeyService.setDailyLimit(id, 3);
  const used = () => usageToday(record).used;
  const folders = () => fs.readdirSync(path.join(root, 'data/scenes')).length + fs.readdirSync(MEDIA).length;
  const done = (taskId: string) => until(async () => {
    const task = (await (await taskRoute.GET(as(key), { params: Promise.resolve({ id: taskId }) })).json()) as any;
    return isDone(task) && task;
  });

  assert.equal((await post({ scenes: [scene('a'), scene('b'), scene('c'), scene('d')] }, { key })).body.error.code, 'daily_limit');
  assert.deepEqual([used(), calls.length], [0, 0]);
  reply = (call, n) => {
    if (n === 2) throw new Error('Muse returned no media: this violates our content policy');
    return follow(call, n);
  };
  const first = await post({ scenes: [scene('a'), scene('b'), scene('c')] }, { key });
  assert.deepEqual([first.status, used()], [202, 3]);
  assert.equal((await done(first.body.id)).status, 'failed');
  assert.equal(used(), 1); // chỉ cảnh 1 đã dựng

  reply = follow;
  const redo = { source_task: first.body.id, redo_scene: { index: 1 } };
  assert.deepEqual((await post({ ...redo, dry_run: true }, { key })).body.redo_scenes, [1, 2]);
  assert.equal(used(), 1);
  const second = await post(redo, { key, idem: 'lam-lai' });
  assert.deepEqual([second.status, used()], [202, 3]);
  assert.equal((await done(second.body.id)).status, 'succeeded');
  const before = folders();
  const over = await post(redo, { key });
  assert.deepEqual([over.status, over.body.error.code, used()], [429, 'daily_limit', 3]);
  assert.equal(folders(), before); // bị từ chối thì không để lại file
  assert.equal((await post(redo, { key, idem: 'lam-lai' })).status, 200);
  assert.equal(used(), 3);
});

test('hủy giữa chừng: dừng ngay, không gửi cảnh sau', { skip }, async () => {
  reply = (call, n) =>
    n === 1
      ? follow(call, n)
      : new Promise((_, reject) => call.signal.addEventListener('abort', () => reject(new Error('Request aborted by client.'))));
  const { body } = await post({ scenes: [scene('a'), scene('b'), scene('c')] });
  await until(() => calls.length === 2);
  await taskRoute.DELETE(as(keyA), { params: Promise.resolve({ id: body.id }) });
  await new Promise((r) => setTimeout(r, 300));
  const task = await view(body.id);
  assert.deepEqual([task.status, calls.length], ['cancelled', 2]);
  assert.deepEqual(task.scenes.map((s: any) => s.status), ['succeeded', 'cancelled', 'cancelled']);
  assert.equal((await download(body.id, 0)).status, 200);
});

test('khởi động lại giữa chừng: chạy tiếp từ cảnh dở, còn nguyên ảnh đầu vào; clip dở không bị dọn', { skip }, async () => {
  reply = (call, n) => (n === 1 ? follow(call, n) : new Promise(() => {})); // tiến trình cũ "chết" ở cảnh 2
  const { body } = await post({ reference_images: [{ url: PIXEL, name: 'meo' }], scenes: [scene('a'), scene('b')] });
  await until(() => calls.length === 2);
  // Clip cảnh 1 quá hạn từ lâu nhưng video chưa ghép xong: lượt dọn phải chừa ra.
  const first = fileOf((await view(body.id)).scenes[0].url);
  fs.utimesSync(first, 1, 1);
  sweepMediaDir(true);
  assert.ok(fs.existsSync(first));

  const saved = fs.readFileSync(TASKS, 'utf8');
  const restart = async () => {
    calls = [];
    reply = follow;
    const service = new TaskService();
    service.start();
    return until(() => {
      const task = service.find(body.id, 'may-a')!;
      return isDone(task) && service.view(task);
    });
  };
  const inputs = path.join(root, 'data/scenes', body.id);
  const backup = path.join(root, 'inputs-copy');
  fs.cpSync(inputs, backup, { recursive: true });
  const task = await restart();
  assert.equal(task.status, 'succeeded', task.error ?? '');
  assert.deepEqual([calls.length, calls[0].images.length], [1, 2]);
  assert.deepEqual(task.scenes.map((s: any) => s.attempts), [1, 2]);

  // Mất file cảnh 1 thì phải làm lại cả cảnh 2 nối theo nó.
  fs.writeFileSync(TASKS, saved);
  fs.cpSync(backup, inputs, { recursive: true });
  fs.rmSync(first, { force: true });
  assert.equal((await restart()).status, 'succeeded');
  assert.equal(calls.length, 2);

  // Mất ảnh đầu vào thì báo hỏng rõ ràng, không làm bừa thiếu ảnh.
  fs.writeFileSync(TASKS, saved);
  fs.rmSync(inputs, { recursive: true, force: true });
  const lost = await restart();
  assert.deepEqual([lost.status, calls.length], ['failed', 0]);
  assert.match(lost.error, /không còn ảnh đầu vào/);
  // "Tiến trình cũ" vẫn giữ chỗ hàng đợi trong bài này; trả lại cho các bài sau.
  await taskRoute.DELETE(as(keyA), { params: Promise.resolve({ id: body.id }) });
});

test('thiếu ffmpeg: từ chối ngay lúc nhận, chưa gửi gì sang Muse', async () => {
  process.env.MUSE_FFMPEG_PATH = '/khong/co/ffmpeg';
  try {
    const got = await post({ scenes: [scene('a')] });
    assert.deepEqual([got.status, got.body.error.code], [501, 'ffmpeg_missing']);
    assert.match(got.body.error.message, /không có ffmpeg/);
    assert.equal(calls.length, 0);
    reply = () => ({ text: '', media: ['/api/media/x.mp4'] });
    assert.equal((await post({ prompt: 'việc thường' })).status, 202); // không có scenes thì không cần ffmpeg
  } finally {
    delete process.env.MUSE_FFMPEG_PATH;
  }
});

test('Idempotency-Key: cùng nội dung trả việc cũ, khác nội dung 409', async () => {
  reply = () => ({ text: '', media: ['/api/media/x.mp4'] });
  const first = await post({ prompt: 'mèo', ratio: '9:16' }, { idem: 'k1' });
  const again = await post({ ratio: '9:16', prompt: 'mèo' }, { idem: 'k1' });
  assert.deepEqual([first.status, again.status, again.body.id], [202, 200, first.body.id]);
  const other = await post({ prompt: 'chó', ratio: '9:16' }, { idem: 'k1' });
  assert.deepEqual([other.status, other.body.error.code], [409, 'idempotency_conflict']);
  assert.equal((await post({ prompt: 'chó' }, { idem: 'k1', key: keyB })).status, 202); // khoá riêng theo API key
  const both = await Promise.all([post({ prompt: 'a' }, { idem: 'k2' }), post({ prompt: 'a' }, { idem: 'k2' })]);
  assert.equal(both[0].body.id, both[1].body.id);
});

test('việc không có scenes: lời nhắc và dạng trả về như cũ', async () => {
  reply = () => ({ text: 'ok', media: ['/api/media/x.mp4'], mediaInfo: [{ url: '/api/media/x.mp4', kind: 'video', duration_sec: 8 }] });
  const task = await make({ prompt: 'mèo', duration: 8, ratio: '9:16', images: [PIXEL, PIXEL], first_frame: true });
  assert.equal('scenes' in task, false);
  assert.equal(calls[0].prompt, 'Tạo video 8 giây tỷ lệ khung hình 9:16: mèo');
  assert.equal(calls[0].idem, task.id);
});
