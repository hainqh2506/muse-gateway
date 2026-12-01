// Dựng lại `.env` theo khuôn `.env.example`: cùng nhóm, cùng thứ tự, cùng chú thích; giá trị cũ giữ nguyên.
// Port từ tools/env_merge.py của repo PA, viết bằng Node để chạy được cả trên Windows không cần Python.
//
// Mỗi dòng key của khuôn: `.env` đang bật key đó thì lấy nguyên dòng của `.env`; chưa có thì lấy dòng khuôn
// (giá trị khuôn bằng mặc định của code, test `env example matches code defaults` kiểm, nên không đổi hành vi).
// Key để comment trong khuôn giữ comment, trừ khi `.env` đang bật nó. Key chỉ có trong `.env` gom vào nhóm
// cuối. Comment cũ của `.env` thay bằng comment của khuôn. Chỉ in tên key, không in giá trị; ngoại lệ là key
// khác giá trị so với khuôn mà cả hai bên đều là cờ (0/1, true/false, on/off, yes/no, hoặc giá trị liệt kê
// trong `# Giá trị: …`): in cả hai, để biết `.env` đang bật hay tắt mà không phải mở file.
//
// Chạy: npm run env:merge                              (xem trước)
//       npm run env:merge -- --apply                   (ghi; sao lưu `.env.bak-<thời gian>` trước)
//       npm run env:merge -- --use-example KEY         (lặp được; lấy lại dòng khuôn cho key)
//       npm run env:merge -- --set KEY=VALUE [--apply] (lặp được; key có trong khuôn, giá trị cùng loại với
//           khuôn: cờ, số, hoặc một giá trị trong `# Giá trị: …`; tên chứa KEY/TOKEN/SECRET/PASSWORD/PRIVATE
//           bị từ chối, giá trị bí mật thì sửa tay trong .env)
//       npm run env:merge -- --env FILE --example FILE

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ACTIVE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;
const COMMENTED = /^\s*#\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;
const CHOICES = /^\s*#\s*Giá trị:\s*(.+)$/i;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NUMBER = /^-?\d+(?:\.\d+)?$/;
const FLAGS = new Set(['true', 'false', '1', '0', 'yes', 'no', 'on', 'off']);
const SECRET_WORDS = ['KEY', 'TOKEN', 'SECRET', 'PASSWORD', 'DSN', 'PRIVATE'];
const EXTRA_HEADER = [
  '# ------------------------------------------------------------------------------',
  '# RIÊNG MÁY NÀY (không có trong .env.example; code không đọc thì xóa, cần thì thêm vào khuôn)',
  '# ------------------------------------------------------------------------------',
];

/** Giá trị sau `=`: bỏ ngoặc bao ngoài; giá trị không ngoặc thì bỏ comment ` #…` cuối dòng. */
export function valueOf(line) {
  const raw = line.slice(line.indexOf('=') + 1).trim();
  if (raw[0] === '"' || raw[0] === "'") {
    const end = raw.indexOf(raw[0], 1);
    return end > 0 ? raw.slice(1, end) : raw.slice(1);
  }
  return raw.split(/\s+#/)[0].trim();
}

/** Dòng bật của từng key; key lặp thì lấy dòng cuối (như cách nạp env). */
export function activeLines(lines) {
  const out = new Map();
  for (const line of lines) {
    const m = line.match(ACTIVE);
    if (m) out.set(m[1], line);
  }
  return out;
}

export function templateKeys(lines) {
  return lines.map((l) => (l.match(ACTIVE) || l.match(COMMENTED))?.[1]).filter(Boolean);
}

/** {key: [giá trị…]} từ dòng `# Giá trị: a | b` đứng ngay trên key (cách bởi các dòng comment khác thì không). */
export function choicesOf(lines) {
  const out = new Map();
  let pending = null;
  for (const line of lines) {
    const c = line.match(CHOICES);
    if (c) { pending = c[1].split('|').map((v) => v.trim()).filter(Boolean); continue; }
    const k = line.match(ACTIVE) || line.match(COMMENTED);
    if (k && pending) out.set(k[1], pending);
    pending = null;
  }
  return out;
}

function kindOf(value, choices) {
  if (choices) return choices.includes(value) ? 'choice' : null;
  if (['true', 'false'].includes(value.toLowerCase())) return 'flag';
  return NUMBER.test(value) ? 'number' : null;
}

export function parseSet(items) {
  const values = new Map();
  for (const item of items) {
    const i = item.indexOf('=');
    const key = i > 0 ? item.slice(0, i) : '';
    if (!NAME.test(key)) throw new Error('--set cần dạng KEY=VALUE (tên key chỉ gồm chữ, số, gạch dưới)');
    values.set(key, item.slice(i + 1));
  }
  return values;
}

function checkSet(key, value, known, example, choices) {
  if (SECRET_WORDS.some((w) => key.toUpperCase().includes(w))) {
    throw new Error(`Không đặt bằng --set được ${key}: tên chứa khóa bí mật, hãy sửa tay trong .env`);
  }
  if (!known.has(key)) throw new Error(`Key không có trong .env.example: ${key}`);
  const allowed = choices.get(key);
  if (allowed) {
    if (!allowed.includes(value)) throw new Error(`Giá trị mới của ${key} phải là một trong: ${allowed.join(' | ')}`);
    return;
  }
  if (!example.has(key)) throw new Error(`Key chỉ là comment trong .env.example, không đặt bằng --set: ${key}`);
  const kind = kindOf(example.get(key));
  if (!kind) throw new Error(`Giá trị mẫu của ${key} không phải cờ true/false hoặc số`);
  if (kindOf(value) !== kind) throw new Error(`Giá trị mới của ${key} không cùng loại với khuôn (cờ true/false hoặc số)`);
}

/** Thay giá trị của dòng bật, giữ tiền tố (`export`) và chú thích cuối dòng. */
function replaceValue(line, value) {
  const i = line.indexOf('=');
  const raw = line.slice(i + 1);
  const comment = raw.match(/\s+#.*$/);
  const keep = comment && !['"', "'"].includes(raw.trim()[0]) ? comment[0] : '';
  return `${line.slice(0, i)}=${value}${keep}`;
}

/** Trả {lines, report}. Báo cáo chỉ chứa tên key. */
export function rebuild(envLines, exampleLines, { useExample = [], setValues = new Map() } = {}) {
  const env = activeLines(envLines);
  const known = new Set(templateKeys(exampleLines));
  const example = new Map([...activeLines(exampleLines)].map(([k, l]) => [k, valueOf(l)]));
  const choices = choicesOf(exampleLines);
  const selected = new Set(useExample);
  const missing = [...selected].filter((k) => !known.has(k));
  if (missing.length) throw new Error(`Key không có trong .env.example: ${missing.sort().join(' ')}`);
  const both = [...selected].filter((k) => setValues.has(k));
  if (both.length) throw new Error(`Không dùng --use-example và --set cho cùng key: ${both.sort().join(' ')}`);
  for (const [k, v] of setValues) checkSet(k, v, known, example, choices);

  const out = [];
  const report = { kept: [], added: [], enabledOptional: [], extra: [], fromExample: [], set: [] };
  for (const line of exampleLines) {
    const active = line.match(ACTIVE);
    const commented = !active && line.match(COMMENTED);
    const key = (active || commented)?.[1];
    if (key && selected.has(key)) {
      out.push(line);
      report.fromExample.push(key);
    } else if (active) {
      let base = env.get(key) ?? line;
      if (setValues.has(key)) {
        if (valueOf(base) !== setValues.get(key)) report.set.push(key);
        base = replaceValue(base, setValues.get(key));
      }
      out.push(base);
      (env.has(key) ? report.kept : report.added).push(key);
    } else if (commented && setValues.has(key)) {
      out.push(`${key}=${setValues.get(key)}`);
      report.set.push(key);
    } else if (commented && env.has(key)) {
      out.push(env.get(key));
      report.enabledOptional.push(key);
    } else {
      out.push(line);
    }
  }
  const extra = [...env.keys()].filter((k) => !known.has(k));
  if (extra.length) {
    out.push('', ...EXTRA_HEADER, ...extra.map((k) => env.get(k)));
    report.extra = extra;
  }
  return { lines: out, report };
}

/** [[key, khuôn, env]] cho key có ở cả hai bên mà khác giá trị; khuôn/env là null nếu không phải cờ. */
export function differences(envLines, exampleLines) {
  const env = new Map([...activeLines(envLines)].map(([k, l]) => [k, valueOf(l)]));
  const example = new Map([...activeLines(exampleLines)].map(([k, l]) => [k, valueOf(l)]));
  const choices = choicesOf(exampleLines);
  const result = [];
  for (const key of [...env.keys()].filter((k) => example.has(k)).sort()) {
    const a = example.get(key);
    const b = env.get(key);
    if (a === b) continue;
    const isFlag = (v) => FLAGS.has(v.toLowerCase()) || !!choices.get(key)?.includes(v);
    result.push(isFlag(a) && isFlag(b) ? [key, a, b] : [key, null, null]);
  }
  return result;
}

function parseArgs(argv) {
  const args = { env: path.join(ROOT, '.env'), example: path.join(ROOT, '.env.example'), apply: false, useExample: [], set: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} cần một giá trị`);
      return argv[++i];
    };
    if (a === '--apply') args.apply = true;
    else if (a === '--env') args.env = path.resolve(next());
    else if (a === '--example') args.example = path.resolve(next());
    else if (a === '--use-example') args.useExample.push(next());
    else if (a === '--set') args.set.push(next());
    else if (a === '-h' || a === '--help') args.help = true;
    else throw new Error(`Tham số không hiểu: ${a}`);
  }
  return args;
}

/** Sao lưu file cũ rồi ghi; file mới tạo với quyền 0600 ngay từ đầu (Windows bỏ qua quyền). */
function writeEnv(file, text) {
  let mode = 0o600;
  if (fs.existsSync(file)) {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const backup = `${file}.bak-${stamp}`;
    fs.copyFileSync(file, backup);
    console.log(`Đã sao lưu: ${path.basename(backup)}`);
    mode = fs.statSync(file).mode & 0o777;
  }
  const fd = fs.openSync(file, 'w', mode);
  try { fs.writeFileSync(fd, text, 'utf8'); } finally { fs.closeSync(fd); }
  fs.chmodSync(file, mode);
}

export function main(argv = process.argv.slice(2)) {
  let args;
  try { args = parseArgs(argv); } catch (e) { console.error(e.message); return 2; }
  if (args.help) {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'));
    return 0;
  }
  if (!fs.existsSync(args.example)) { console.error(`Không thấy ${args.example}`); return 2; }
  let envText = '';
  let exampleLines;
  try {
    envText = fs.existsSync(args.env) ? fs.readFileSync(args.env, 'utf8') : '';
    exampleLines = fs.readFileSync(args.example, 'utf8').split(/\r?\n/);
    if (exampleLines.at(-1) === '') exampleLines.pop();
  } catch (e) {
    console.error(`Không đọc được file cấu hình (${e.code || e.name})`);
    return 2;
  }
  const envLines = envText ? envText.split(/\r?\n/).filter((l, i, all) => i < all.length - 1 || l !== '') : [];
  let result;
  try {
    result = rebuild(envLines, exampleLines, { useExample: args.useExample, setValues: parseSet(args.set) });
  } catch (e) {
    console.error(e.message); // thông điệp chỉ chứa tên key, không chứa giá trị
    return 2;
  }
  const { lines, report } = result;
  const newText = lines.join('\n') + '\n';
  if (!envText) console.log(`SẼ TẠO FILE MỚI: ${path.basename(args.env)} (chưa có file hiện tại)`);
  const list = (a) => a.join(' ') || '—';
  console.log(`Giữ giá trị của .env (${report.kept.length} key)`);
  if (args.useExample.length) console.log(`Lấy giá trị từ khuôn (${report.fromExample.length}): ${list(report.fromExample)}`);
  if (args.set.length) console.log(`Đặt theo --set, sẽ đổi (${report.set.length}): ${list(report.set)}`);
  console.log(`Thêm từ khuôn, giá trị mặc định (${report.added.length}): ${list(report.added)}`);
  console.log(`Key tùy chọn đang bật trong .env (${report.enabledOptional.length}): ${list(report.enabledOptional)}`);
  console.log(`Chỉ có trong .env, gom nhóm cuối (${report.extra.length}): ${list(report.extra)}`);
  const changed = differences(envLines, exampleLines);
  console.log(`Khác giá trị so với khuôn (${changed.length}):`);
  for (const [key, a, b] of changed) console.log(b !== null ? `  ${key}: khuôn=${a}, .env=${b}` : `  ${key}: khác`);
  if (newText === envText) { console.log('.env đã đúng khuôn, không có gì để ghi.'); return 0; }
  if (!args.apply) { console.log('Xem trước. Chạy lại với --apply để ghi.'); return 0; }
  try { writeEnv(args.env, newText); } catch (e) { console.error(`Không ghi được file cấu hình (${e.code || e.name})`); return 2; }
  const detail = args.set.length ? 'key chỉ định đặt theo --set, còn lại giữ nguyên'
    : args.useExample.length ? 'key chỉ định lấy giá trị khuôn' : 'giá trị cũ giữ nguyên';
  console.log(`Đã dựng lại ${path.basename(args.env)} theo khuôn; ${detail}.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main();
}
