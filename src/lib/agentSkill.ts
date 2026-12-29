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
| GET | \`/v1/status\` | Xem số tài khoản sẵn sàng/bận/cooldown, hàng chờ, \`video_eta_seconds\`, và \`usage_today\` của key đang gọi |
| POST | \`/v1/uploads\` | Tải ảnh tham chiếu (multipart, trường \`file\`, JPG/PNG/WEBP/GIF ≤ 20 MB) → \`{"url", "expires_at"}\` sống 72 giờ |
| POST | \`/v1/tasks\` | Tạo tác vụ video/ảnh/voice → \`202\` + đối tượng task (\`status: "queued"\`) |
| GET | \`/v1/tasks/{id}\` | Xem trạng thái, \`queue_position\`, \`eta_seconds\`, và lấy \`url\` tải file khi \`succeeded\` |
| GET | \`/v1/tasks/{id}/content\` | Tải thẳng file mp4/ảnh (cần Bearer key) |
| GET | \`/v1/tasks/{id}/scenes/{n}/content\` | Tải riêng clip của cảnh \`n\` (đếm từ 0) trong video nhiều cảnh |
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
- **Chống trùng lặp:** gửi header \`Idempotency-Key: <chuỗi duy nhất>\` (hoặc field \`idempotency_key\` trong JSON) — gửi lại cùng khoá và cùng nội dung thì nhận lại đúng task cũ (HTTP 200), không tạo trùng; cùng khoá mà nội dung khác thì bị từ chối \`409\` (\`idempotency_conflict\`).
  - Khoá nhớ riêng theo từng API key, còn nguyên qua lần khởi động lại, và sống bằng hồ sơ task: gateway giữ 500 task xong gần nhất (tính chung mọi key), không có hạn theo giờ. Task bị đẩy khỏi danh sách đó hoặc bị xoá trên Dashboard thì khoá được coi là mới.

## Video dài nhiều cảnh — \`scenes\`
Dùng khi cần video 15–60 giây liền mạch: gateway tạo lần lượt từng cảnh, lấy khung cuối cảnh trước làm khung đầu cảnh sau, rồi ghép thành MỘT file mp4 (H.264 + AAC).
\`\`\`json
{
  "model": "${defaultVideoModel}",
  "prompt": "Phong cách chung cho mọi cảnh: hoạt hình 3D, màu tươi (tuỳ chọn)",
  "aspect_ratio": "9:16",
  "reference_images": [{ "url": "${origin}/api/media/upload-….png", "name": "meo" }],
  "scenes": [
    { "prompt": "@meo chạy qua cánh đồng, máy quay theo sát", "duration": 8 },
    { "prompt": "@meo nhảy lên hàng rào", "duration": 6 },
    { "prompt": "Cận cảnh @meo cười", "duration": 5, "transition": "cut" }
  ]
}
\`\`\`
- \`scenes\`: 1–8 cảnh. Mỗi cảnh cần \`prompt\` và \`duration\` 4–15 giây; **nên để 4–10 giây**. Cảnh ngắn hơn 4 giây thì gộp vào cảnh bên cạnh. Không đặt \`duration\` ở ngoài.
- \`transition\`: \`"continue"\` (mặc định từ cảnh 2) nối liền từ khung cuối cảnh trước; \`"cut"\` cắt sang cảnh mới. Viết lời nhắc cảnh \`continue\` như hành động diễn tiếp ngay, cùng bối cảnh; đổi góc máy hay địa điểm thì dùng \`cut\`.
- Ảnh: \`reference_images\` dùng cho mọi cảnh, hoặc chọn riêng bằng \`reference_names: ["meo"]\` trong cảnh (vắng hoặc rỗng = dùng tất cả). \`image_url\`/\`images\`/\`first_frame\` ở ngoài chỉ dùng cho cảnh 1. Cảnh \`cut\` có thể có khung đầu riêng: \`"image_url": "…", "first_frame": true\`; cảnh \`continue\` gửi khung đầu riêng thì bị từ chối. Tối đa 15 ảnh mỗi cảnh, 24 ảnh cả video.
- \`background_music\`: mặc định \`false\`, gateway dặn Muse không chèn nhạc nền để tiếng khỏi đổi nhạc ở chỗ nối; đặt \`true\` để bỏ lời dặn. Mức tiếng giữa các cảnh được cân cho đều khi ghép; clip riêng từng cảnh giữ tiếng gốc.
- Cả video chiếm một chỗ trong hàng đợi, mất chừng 1–5 phút **mỗi cảnh**. Cảnh lỗi hạ tầng tự thử lại một lần; gateway khởi động lại thì làm tiếp từ cảnh dở.
- Task trả thêm mảng \`scenes\`, mỗi cảnh có:
  - \`index\` (đếm từ 0), \`status\` (\`pending\` | \`running\` | \`succeeded\` | \`failed\` | \`cancelled\`), \`attempts\` (\`0\` = dùng lại clip của task gốc), \`error\`, \`error_code\`, \`note\`.
  - \`duration_sec\`: độ dài clip gốc của cảnh. \`start_sec\`, \`end_sec\`: mốc thật của cảnh trong file đã ghép, có khi cả video xong; dùng hai mốc này để đặt chữ, lồng tiếng. Chỗ nối bỏ khung trùng và có thể cắt tới 0,5 giây đuôi cảnh, nên video hơi ngắn hơn tổng \`duration\`.
  - \`url\`: clip riêng của cảnh, có ngay khi cảnh xong, kể cả khi cả video hỏng.
  - \`join\`: \`{"kind", "similarity"}\`, cảnh 1 là \`null\`. \`kind\`: \`seamless\` liền hình; \`color_matched\` liền hình, có chỉnh màu nhẹ; \`cut\` theo yêu cầu; \`dissolve\` nghĩa là Muse không theo khung đầu dù đã làm lại, chỗ nối che bằng chuyển cảnh mờ 0,3 giây (hai cảnh chồng nhau) — nên xem lại hoặc làm lại cảnh đó.
- Hỏng giữa chừng: \`error\` nói rõ cảnh nào, \`error_code\` của task là của cảnh đó.
- Máy chạy gateway thiếu ffmpeg thì request bị từ chối ngay với \`501\` (\`ffmpeg_missing\`).

### Làm lại một cảnh
\`\`\`json
{ "source_task": "task_…", "redo_scene": { "index": 1, "prompt": "lời nhắc mới (tuỳ chọn)", "duration": 6 }, "dry_run": true }
\`\`\`
- Tạo task mới dùng lại các cảnh còn tốt; task gốc không đổi. Các cảnh \`continue\` ngay sau cảnh sửa cũng phải làm lại, tới chỗ \`cut\` kế tiếp; cảnh từng hỏng hoặc đã mất file cũng vậy.
- \`"dry_run": true\` chỉ trả \`{"redo_scenes": [1, 2], "keep_scenes": [0]}\`, không tạo gì: gọi trước để biết tốn mấy lượt. Bỏ \`dry_run\` để làm thật.
- Mọi thiết lập khác lấy từ task gốc. Làm lại được chừng nào ảnh đầu vào còn trên gateway (bằng hạn giữ file kết quả).

## Hạn mức video mỗi ngày
- Mỗi API key có số clip video dựng được trong một ngày. Video thường tính 1; video \`scenes\` tính mỗi cảnh 1; làm lại cảnh tính số cảnh trong \`redo_scenes\` của \`dry_run\`. Gửi lại cùng \`Idempotency-Key\` không tính thêm; clip Muse không dựng được thì trả lại lượt. Ảnh, giọng, chat không tính.
- Xem trước khi gửi lô: \`GET /v1/status\` → \`usage_today: {"used", "limit", "resets_at"}\` (\`limit: 0\` = không giới hạn).
- Hết lượt: HTTP \`429\`, \`error.code = "daily_limit"\`, header \`Retry-After\` (giây tới lúc đặt lại). Đừng thử lại dồn dập; dừng lô, chờ tới \`resets_at\` hoặc xin tăng hạn mức. Việc đang chạy không bị ảnh hưởng.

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
- \`GET ${base}/status\`: Pool readiness, active queue depth, estimated video ETA, and this key's \`usage_today\` (daily video clip quota; over it, task creation returns \`429\` \`daily_limit\` with \`Retry-After\`).
- \`POST ${base}/uploads\`: Multipart upload (\`file\`) for reference images (JPG/PNG/WEBP/GIF <= 20 MB, 72h TTL).
- \`POST ${base}/tasks\`: Create an async generation task (\`muse-video\`, \`muse-image\`, \`muse-voice\`, \`muse-chat\`). Supports \`Idempotency-Key\` header, \`duration\`, \`ratio\`/\`aspect_ratio\`, \`image_url\`, \`first_frame\`, \`reference_images\`, and \`webhook_url\`.
- \`POST ${base}/tasks\` with \`scenes: [{prompt, duration, transition?: "continue"|"cut"}]\` (1-8 scenes, 4-15 s each, 4-10 s recommended): chained scenes stitched into one mp4. Redo one scene with \`source_task\` + \`redo_scene: {index, prompt?, duration?}\`; add \`dry_run: true\` to preview which scenes rerun.
- \`GET ${base}/tasks/{id}/scenes/{n}/content\`: Download one scene's clip (0-based).
- \`GET ${base}/tasks/{id}\`: Poll single task status, \`eta_seconds\`, \`expires_at\`, and output \`url\`.
- \`GET ${base}/tasks?ids=id1,id2,...\`: Batch-poll up to 200 tasks in one call.
- \`DELETE ${base}/tasks/{id}\`: Cancel waiting on a running/queued task.
- \`GET ${base}/models\`: List available models and combos.
${comboList}
## Auth
- Header: \`Authorization: Bearer $MUSE_GATEWAY_KEY\`
`;
}
