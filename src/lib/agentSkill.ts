// Dynamic SKILL.md and llms.txt generators for AI agents (Claude Code, Codex,
// Cursor, ChatGPT, Gemini, Windsurf, n8n/Make). Uses the caller's actual
// gateway origin and live combo list; never embeds any secret API key.

export interface SkillComboInfo {
  name: string;
  kind: string;
}

export function normalizeOrigin(raw: string): string {
  return raw.replace(/\/+$/, '').replace(/\/v1$/i, '');
}

export function buildSkillMd(rawOrigin: string, combos: SkillComboInfo[] = []): string {
  const origin = normalizeOrigin(rawOrigin);
  const base = `${origin}/v1`;
  const videoCombos = combos.filter((c) => c.kind === 'video');
  const otherCombos = combos.filter((c) => c.kind !== 'video');

  const comboLines = combos.length
    ? `\n### Combo hiện có trên gateway này\n${combos.map((c) => `- \`${c.name}\` (${c.kind})`).join('\n')}\n`
    : '';

  const defaultVideoModel = videoCombos[0]?.name || 'muse-video';

  return `---
name: muse-gateway-video
description: Tạo video AI có tiếng (từ mô tả hoặc ảnh tham chiếu) qua Muse Gateway tự host (${base}). Dùng khi cần tạo clip video AI hàng loạt từ máy khác, ảnh thành video, hoặc tích hợp Muse Gateway vào app/tool/n8n/AI agent.
---

# Muse Gateway — Video AI Pool qua REST API

Bạn (AI agent) đang giúp tôi gọi **Muse Gateway** để tạo video AI (và ảnh/giọng đọc/chat nếu API key được cấp quyền). Đọc kỹ hướng dẫn này rồi viết mã tích hợp đúng chuẩn bên dưới.

Khoá API: đọc từ biến môi trường \`MUSE_GATEWAY_KEY\` (dạng \`sk-muse-…\`, tạo trên Dashboard → tab Endpoint). Không ghi cứng khoá vào mã nguồn.

## Cơ bản
- Gốc API: \`${base}\` · JSON vào, JSON ra.
- Xác thực: header \`Authorization: Bearer $MUSE_GATEWAY_KEY\`.
- Model chính cho video: \`${defaultVideoModel}\` (hoặc \`muse-video\`). Các model khác (nếu key được phép): \`muse-image\`, \`muse-voice\`, \`muse-chat\`.${comboLines}${otherCombos.length ? '' : ''}
- Xử lý bất đồng bộ: video mất 1–5 phút để dựng (lúc pool đông có thể lâu hơn), luôn dùng **Task API** (\`POST /v1/tasks\`) rồi poll hoặc dùng webhook.

## Endpoint
| Phương thức | Đường dẫn | Việc |
|---|---|---|
| GET | \`/v1/status\` | Xem số tài khoản sẵn sàng/bận/cooldown, hàng chờ và \`video_eta_seconds\` |
| POST | \`/v1/uploads\` | Tải ảnh tham chiếu (multipart, trường \`file\`, JPG/PNG/WEBP/GIF ≤ 20 MB) → \`{"url", "expires_at"}\` sống 72 giờ |
| POST | \`/v1/tasks\` | Tạo tác vụ video/ảnh/voice → \`202\` + đối tượng task (\`status: "queued"\`) |
| GET | \`/v1/tasks/{id}\` | Xem trạng thái, \`queue_position\`, \`eta_seconds\`, và lấy \`url\` tải file khi \`succeeded\` |
| GET | \`/v1/tasks/{id}/content\` | Tải thẳng file mp4/ảnh (cần Bearer key) |
| GET | \`/v1/tasks?ids=task_a,task_b,…\` | Kiểm tra hàng loạt tới 200 task trong 1 request |
| GET | \`/v1/tasks?limit=20\` | Danh sách task gần nhất của key (mới nhất trước, tối đa 100) |
| DELETE | \`/v1/tasks/{id}\` | Huỷ chờ một task đang chạy |
| GET | \`/v1/models\` | Danh sách model và combo khả dụng |

## Tạo video — POST /v1/tasks
\`\`\`json
{
  "model": "${defaultVideoModel}",
  "prompt": "Ổ bánh mì giòn bẻ đôi, khói nóng bốc lên, cận cảnh, ánh sáng ấm",
  "duration": 10,
  "ratio": "9:16",
  "image_url": "${origin}/api/media/upload-….jpg",
  "first_frame": true,
  "webhook_url": "https://… (tuỳ chọn)",
  "webhook_secret": "choose-a-secret (tuỳ chọn)"
}
\`\`\`
- \`prompt\`: bắt buộc (≤ 20.000 ký tự), tiếng Việt hoặc tiếng Anh đều được.
- \`duration\`: 1–60 giây (khuyến nghị 8–10 giây mỗi clip để ổn định nhất; video dài hơn nếu Muse trả ngắn hơn sẽ có \`partial: true\`).
- \`ratio\` (hoặc \`aspect_ratio\`): \`"16:9"\` | \`"9:16"\` | \`"1:1"\` | \`"4:3"\` | \`"3:4"\`.
- Ảnh tham chiếu (tối đa 16 ảnh, dùng một trong các cách):
  - \`image_url\`: 1 URL ảnh (từ \`/v1/uploads\` hoặc link công khai). Kết hợp \`"first_frame": true\` để ép ảnh làm khung hình đầu tiên.
  - \`images\`: mảng URL hoặc \`data:image/...;base64,...\`.
  - \`reference_images\`: mảng \`[{"url": "…", "name": "meo"}, …]\` để gọi trong prompt bằng \`@meo\`.
- \`source_task\`: truyền ID task trước đó để tiếp tục chỉnh sửa trên cùng thread và tài khoản.
- **Chống trùng lặp:** gửi header \`Idempotency-Key: <chuỗi duy nhất>\` (hoặc field \`idempotency_key\` trong JSON) — gửi lại cùng khoá nhận lại đúng task cũ, không tạo trùng.

## Luồng chuẩn (bắt buộc làm đúng)
1. (Tuỳ chọn) Gọi \`GET /v1/status\` để biết pool còn bao nhiêu account sẵn sàng và \`video_eta_seconds\`.
2. Nếu có ảnh local trên máy client, upload qua \`POST /v1/uploads\` trước để lấy \`url\`.
3. Gọi \`POST /v1/tasks\` kèm header \`Idempotency-Key\` → lưu \`id\`.
4. Chờ kết quả: poll \`GET /v1/tasks/{id}\` mỗi 10–15 giây (hoặc gộp lô với \`GET /v1/tasks?ids=…\`), hoặc nhận qua \`webhook_url\`. **Không tự huỷ sớm khi chờ lâu** — đọc \`eta_seconds\` để hiển thị tiến độ.
5. Khi \`status === "succeeded"\`: tải file mp4 từ \`url\` về lưu trữ ở máy client trước thời điểm \`expires_at\`.
6. Nếu \`status === "failed"\`: đọc \`error\` (câu chữ) và \`error_code\` (cho máy) để xử lý:
   - \`content_blocked\`: Muse từ chối nội dung, sửa lời nhắc. \`geo_blocked\`: chặn vùng. \`no_account\`: hết tài khoản dùng được. \`invalid_input\`: dữ liệu gửi vào sai.
   - \`no_media\`: Muse không tạo ra file. \`timeout\`: quá giờ. \`internal\`: lỗi khác. Có thể thử lại với \`Idempotency-Key\` mới.
   - \`media_fetch_failed\`: Muse ĐÃ làm xong nhưng gateway không lấy được file; gửi lại sẽ tốn thêm một lượt. Kết quả còn trong cuộc chat ở \`thread_url\`.

## Webhook (tuỳ chọn)
- Gateway gửi \`POST\` JSON \`{"event": "task.succeeded" | "task.failed" | "task.cancelled", "task": { ... }}\` (tự retry 2 lần nếu không trả 2xx).
- Khi đặt \`webhook_secret\`, kiểm tra chữ ký trên raw body qua header \`X-Muse-Signature: sha256=<HMAC-SHA256 hex>\`.

## Ví dụ Python (upload ảnh tuỳ chọn → tạo video → chờ → tải mp4)
\`\`\`python
import os, time, uuid, requests

BASE = "${base}"
HEADERS = {"Authorization": f"Bearer {os.environ['MUSE_GATEWAY_KEY']}"}

def create_video(prompt, duration=10, ratio="9:16", image_path=None, out="video.mp4"):
    payload = {"model": "${defaultVideoModel}", "prompt": prompt, "duration": duration, "ratio": ratio}
    if image_path:
        with open(image_path, "rb") as f:
            up = requests.post(f"{BASE}/uploads", headers=HEADERS, files={"file": f}, timeout=60)
            up.raise_for_status()
            payload["image_url"] = up.json()["url"]
            payload["first_frame"] = True

    r = requests.post(
        f"{BASE}/tasks",
        headers={**HEADERS, "Idempotency-Key": str(uuid.uuid4())},
        json=payload,
        timeout=30,
    )
    r.raise_for_status()
    task = r.json()

    while task["status"] in ("queued", "running"):
        time.sleep(10)
        task = requests.get(f"{BASE}/tasks/{task['id']}", headers=HEADERS, timeout=30).json()

    if task["status"] != "succeeded":
        raise RuntimeError(task.get("error") or f"Task {task['status']}")

    with requests.get(task["url"], stream=True, timeout=120) as resp:
        resp.raise_for_status()
        with open(out, "wb") as o:
            for chunk in resp.iter_content(1 << 20):
                o.write(chunk)
    return out
\`\`\`

## Ví dụ Node.js 18+
\`\`\`js
const BASE = "${base}";
const HEADERS = {
  Authorization: \`Bearer \${process.env["MUSE_GATEWAY_KEY"]}\`,
  "Content-Type": "application/json",
};

const res = await fetch(\`\${BASE}/tasks\`, {
  method: "POST",
  headers: { ...HEADERS, "Idempotency-Key": crypto.randomUUID() },
  body: JSON.stringify({
    model: "${defaultVideoModel}",
    prompt: "Chú mèo cam lướt sóng, máy quay theo sát, điện ảnh",
    duration: 10,
    ratio: "9:16",
  }),
});
let task = await res.json();
while (task.status === "queued" || task.status === "running") {
  await new Promise((r) => setTimeout(r, 10_000));
  task = await (await fetch(\`\${BASE}/tasks/\${task.id}\`, { headers: HEADERS })).json();
}
if (task.status === "succeeded") {
  const buf = Buffer.from(await (await fetch(task.url)).arrayBuffer());
  (await import("node:fs")).writeFileSync("video.mp4", buf);
}
\`\`\`

## cURL nhanh
\`\`\`bash
curl -X POST ${base}/tasks \\
  -H "Authorization: Bearer $MUSE_GATEWAY_KEY" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: clip-001" \\
  -d '{"model":"${defaultVideoModel}","prompt":"Đàn cá koi bơi dưới ánh nắng sớm","duration":10,"ratio":"16:9"}'

curl ${base}/tasks/TASK_ID -H "Authorization: Bearer $MUSE_GATEWAY_KEY"
\`\`\`
`;
}

export function buildLlmsTxt(rawOrigin: string, combos: SkillComboInfo[] = []): string {
  const origin = normalizeOrigin(rawOrigin);
  const base = `${origin}/v1`;
  const comboList = combos.length
    ? `\n## Combos\n${combos.map((c) => `- ${c.name} (${c.kind})`).join('\n')}\n`
    : '';

  return `# Muse Gateway

> Self-hosted Muse AI account pool with an OpenAI-compatible & async Video Task API at ${base}.

## Agent Integration
- [SKILL.md](${origin}/SKILL.md): Complete integration guide for AI agents (Claude Code, Codex, Cursor, Windsurf, n8n/Make) with Python, Node.js, and cURL examples.

## Core Endpoints
- \`GET ${base}/status\`: Pool readiness, active queue depth, and estimated video ETA.
- \`POST ${base}/uploads\`: Multipart upload (\`file\`) for reference images (JPG/PNG/WEBP/GIF <= 20 MB, 72h TTL).
- \`POST ${base}/tasks\`: Create an async generation task (\`muse-video\`, \`muse-image\`, \`muse-voice\`, \`muse-chat\`). Supports \`Idempotency-Key\` header, \`duration\`, \`ratio\`/\`aspect_ratio\`, \`image_url\`, \`first_frame\`, \`reference_images\`, and \`webhook_url\`.
- \`GET ${base}/tasks/{id}\`: Poll single task status, \`eta_seconds\`, \`expires_at\`, and output \`url\`.
- \`GET ${base}/tasks?ids=id1,id2,...\`: Batch-poll up to 200 tasks in one call.
- \`DELETE ${base}/tasks/{id}\`: Cancel waiting on a running/queued task.
- \`GET ${base}/models\`: List available models and combos.
${comboList}
## Auth
- Header: \`Authorization: Bearer $MUSE_GATEWAY_KEY\`
`;
}
