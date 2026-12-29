# Muse Gateway — Handoff & Hướng dẫn Host Video Pool trên Máy Phụ (Linux)

Tài liệu này tóm tắt toàn bộ các nâng cấp đã thực hiện trên nhánh `linux-local` và hướng dẫn từng bước để **Claude Code** (hoặc người vận hành) triển khai `muse-gateway` chạy 24/7 trên máy phụ Linux, phục vụ nhiều máy client gọi vào tạo video AI qua Proxy Mỹ (vượt chặn vùng).

---

## 1. Tóm tắt các nâng cấp đã hoàn thành (nhánh `linux-local`)

### A. Vượt chặn vùng & Hệ thống Proxy/VPN
- **Proxy mặc định cho cả pool (`MUSE_DEFAULT_PROXY` + Settings UI):**
  - Cấu hình trong `.env` (`MUSE_DEFAULT_PROXY=http://user:pass@host:port`) hoặc tại Dashboard → **Tài khoản** → **Proxy mặc định**.
  - Áp dụng đồng bộ cho: Chrome driver ([src/lib/museDriver.ts](src/lib/museDriver.ts)), Login Capture (đăng nhập acc mới), Test session ([src/app/api/sessions/test/route.ts](src/app/api/sessions/test/route.ts)), và Auto-heal ([src/lib/musePool.ts](src/lib/musePool.ts)).
  - **Lưu ý quan trọng:** Với proxy có `user:pass`, **luôn dùng `http://`** (Chrome/Puppeteer không hỗ trợ xác thực `user:pass` cho `socks5://`).
- **Kiểm tra IP & Vùng (`POST /api/proxy/check`):**
  - Client thuần Node hỗ trợ HTTP/HTTPS CONNECT & SOCKS5 ([src/lib/proxyFetch.ts](src/lib/proxyFetch.ts)), hiển thị IP egress, mã quốc gia (`US`/`SG`...), ISP và độ trễ ngay trên Dashboard.
- **Nhận diện chặn vùng (Geo-block):**
  - `musePool.classifyError` phát hiện lỗi geo-block, tự cooldown 15 phút và ghi cảnh báo rõ trên card account.

### B. Nâng cấp Video Task API & Độ ổn định Pool
- **Fix lỗi cắt sớm video 8–10 giây (`Muse returned no media`):**
  - Trong [src/lib/museDriver.ts](src/lib/museDriver.ts), mọi tác vụ `muse-video` (kể cả clip ngắn 8–10 giây) đều được chờ đủ `MUSE_LONG_RENDER_GRACE_MS` (mặc định 300 giây) thay vì thoát sớm ở 60 giây.
- **Hàng đợi FIFO thật + Fair Queue theo API Key ([src/lib/taskQueue.ts](src/lib/taskQueue.ts), [src/lib/tasks.ts](src/lib/tasks.ts)):**
  - Task mới vào nằm trạng thái `queued` (trả `queue_position`, `eta_seconds`), worker rút đúng bằng công suất pool (`eligible_accounts × lanesPerAccount`) và xoay vòng công bằng giữa các máy/key.
  - Hỗ trợ `maxConcurrent` trên từng API key (chỉnh trong Dashboard → **Connect / Endpoint** → mở rộng key), kèm thống kê `OK / tổng` và số task `chạy / chờ`.
  - Task đang `queued` (không chứa ảnh in-memory) tự tiếp tục chạy sau khi gateway restart.
- **Auto-retry thông minh:**
  - Tự retry 1 lần sang account khác khi gặp lỗi hạ tầng/proxy/timeout hoặc `Muse returned no media` (không retry lỗi vi phạm chính sách hay geo-block).
- **Endpoint mới phục vụ máy client & batch workflow:**
  - `POST /v1/uploads`: upload ảnh tham chiếu dạng `multipart/form-data` (≤ 20 MB, sống 72h), dùng thẳng URL trả về trong `/v1/tasks` kể cả qua Tailscale/Tunnel.
  - `GET /v1/status`: trả trạng thái pool (sẵn sàng/bận/cooldown), hàng chờ và `video_eta_seconds`.
  - `GET /v1/tasks?ids=id1,id2,...`: batch-poll tối đa 200 task trong 1 lệnh.
  - `GET /v1/tasks/{id}/content`: tải thẳng file mp4/ảnh có xác thực Bearer key.
  - `POST /v1/tasks`: hỗ trợ thêm header `Idempotency-Key`, `aspect_ratio`, `image_url`, `first_frame: true/false`, và `reference_images: [{ url, name }]` (gọi `@tên` trong prompt).

- **Lấy file video chắc tay hơn ([src/lib/videoCard.ts](src/lib/videoCard.ts)):**
  - Mở thẻ video nhiều lượt với nhiều cách bấm, tổng hạn `MUSE_VIDEO_OPEN_TIMEOUT_MS` (mặc định 180 giây); còn đang tải thì chờ tiếp.
  - Muse đã có kết quả mà lấy file hỏng thì tải lại đúng cuộc chat đó để lấy, **không tạo video mới**. Vẫn hỏng thì `error_code: "media_fetch_failed"` kèm `thread_url`.
  - Trang im 2 phút mà chưa có video thì tự tải lại, phòng khi mất kết nối đẩy (hay gặp qua proxy chậm).
  - Mỗi lần hỏng ghi `<MUSE_DATA_DIR>/data/debug/media-*.json` (giữ 20 bản): cấu trúc thẻ và trạng thái các `<video>`, đã bỏ chữ, địa chỉ, tên file.

### C. Nạp nhanh lô tài khoản & Quản trị Pool
- **Thư mục `batches/` an toàn git (`<MUSE_DATA_DIR>/data/batches/`):**
  - Tự hiểu định dạng `email|password|invite_code|cookie` (lấy `email` làm tên card, cột cookie có `hatch_sess=` làm session) lẫn cookie thuần ([src/lib/accountBatch.ts](src/lib/accountBatch.ts)).
  - API `POST /api/sessions/sync-batches` + nút **Quét thư mục `batches/` (.txt)** trên trang Accounts.
  - Fix bug trùng `sessionId` khi import nhanh nhiều tài khoản cùng millisecond.
- **Thao tác hàng loạt trên Dashboard Accounts:**
  - **Xoá cooldown tất cả** (`POST /api/pool { action: "resetAllCooldowns" }`).
  - **Xoá acc hết hạn (DEAD)** (`DELETE /api/sessions?dead=1`).

### D. Tích hợp AI Agent (`SKILL.md` + `llms.txt`)
- Route công khai động `GET /SKILL.md` và `GET /llms.txt` ([src/lib/agentSkill.ts](src/lib/agentSkill.ts)), tự gắn đúng Base URL hiện tại và danh sách combo.
- Card **Tích hợp bằng AI agent** (nút **Chép cho agent**, **Tải SKILL.md**, **llms.txt**) và nút **+ Key chỉ gen video** (tự giới hạn key chỉ gọi `muse-video`) trên trang Endpoint/Connect.

---

## 2. Quy trình Deploy trên Máy Phụ (Linux 24/7)

### Yêu cầu môi trường trên máy phụ
- Ubuntu/Debian Linux, **Node.js >= 20.9**, **Google Chrome** (hoặc Chromium), **Tailscale** (khuyên dùng để các máy nội bộ gọi vào ổn định) hoặc `cloudflared`.

### Bước 1 — Clone repo và cài đặt
```bash
git clone -b linux-local https://github.com/hainqh2506/muse-gateway.git
cd muse-gateway
npm ci
```

### Bước 2 — Tạo cấu hình `.env`
```bash
cp .env.example .env
```
Mở `.env` và điền tối thiểu các dòng sau:
```env
MUSE_DATA_DIR=/duong/dan/toi/muse-gateway/data
MUSE_DEFAULT_PROXY=http://<USER>:<PASS>@<IP>:<HTTP_PORT>
MUSE_PORT=1412

# Khuyên bật trên máy phụ để không bị đầy ổ đĩa khi gen nhiều video:
MUSE_MEDIA_EPHEMERAL=1
MUSE_MEDIA_GRACE_MIN=60
```
*(Nếu chạy Chrome trong container hoặc dưới quyền root không hỗ trợ sandbox, đặt thêm `MUSE_CHROME_NO_SANDBOX=1`.)*

### Bước 3 — Build bản production (`standalone`)
```bash
npm test
npm run build
```
Lệnh `npm run build` tự chạy `postbuild` copy `public/` và `.next/static/` vào `.next/standalone/`.

### Bước 4 — Đưa dữ liệu tài khoản sang máy phụ (chọn 1 trong 2 cách)
- **Cách 1 (Giữ nguyên 100% acc + API keys + settings):** Trên máy cũ vào Dashboard → **Tài khoản** → `⋯` → **Sao lưu toàn bộ (backup)** tải file `.json`. Sau khi bật máy phụ, vào Dashboard → `⋯` → **Khôi phục backup…**.
- **Cách 2 (Nạp từ file `.txt`):** Chép các file `dhXXXXXX.txt` (`email|password|invite_code|cookie`) vào `<MUSE_DATA_DIR>/data/batches/`, rồi trên Dashboard bấm `⋯` → **Quét thư mục `batches/` (.txt)** → **Kiểm tra tất cả**.

### Bước 5 — Chạy nền 24/7 bằng `systemd` (user service)
Tạo file `~/.config/systemd/user/muse-gateway.service`:
```ini
[Unit]
Description=Muse Gateway Video Pool
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=%h/muse-gateway
EnvironmentFile=%h/muse-gateway/.env
Environment=NODE_ENV=production
Environment=HOSTNAME=127.0.0.1
Environment=PORT=1412
ExecStart=/usr/bin/env node .next/standalone/server.js
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

Kích hoạt và bật linger (để service vẫn chạy ngay cả khi không đăng nhập SSH/Desktop):
```bash
systemctl --user daemon-reload
systemctl --user enable --now muse-gateway
loginctl enable-linger "$USER"
systemctl --user status muse-gateway
```

### Bước 6 — Mở truy cập cho các máy khác & kiểm chứng
1. Bật **Tailscale** (hoặc **Cloudflare Tunnel**) trên Dashboard → **Connect / Endpoint** (`http://127.0.0.1:1412/endpoint`).
2. Bấm **+ Key chỉ gen video** để tạo key riêng cho từng máy client, đặt **Giới hạn đồng thời (Fair Queue)** (ví dụ `2 video cùng lúc`) nếu có nhiều máy cùng gọi.
3. Kiểm tra nhanh từ terminal:
   ```bash
   curl -s http://127.0.0.1:1412/api/health
   curl -s http://127.0.0.1:1412/v1/status -H "Authorization: Bearer <KEY>"
   curl -s http://127.0.0.1:1412/SKILL.md | head -n 20
   ```
4. Bấm **Chép cho agent** (hoặc tải `SKILL.md`) gửi cho các máy client / AI agent.

---

## 3. Đề xuất cải tiến tiếp theo (giao Claude Code triển khai khi cần)

1. **Multi-scene Video Chaining (`scenes` + `ffmpeg` last-frame bridging):**
   - **Mục tiêu:** Tạo video dài (20–60s+) gồm nhiều cảnh nhỏ liền mạch theo kịch bản, không bị phụ thuộc việc Muse tự nối (hay bị `partial: true`).
   - **API contract đề xuất (`POST /v1/tasks`):**
     ```json
     {
       "model": "muse-video",
       "aspect_ratio": "9:16",
       "reference_images": [{ "url": "...", "name": "nhanvat" }],
       "scenes": [
         { "prompt": "Cảnh 1: ...", "duration": 8 },
         { "prompt": "Cảnh 2: ...", "duration": 8 },
         { "prompt": "Cảnh 3: ...", "duration": 8 }
       ]
     }
     ```
   - **Luồng xử lý phía gateway:**
     1. Chạy tuần tự từng cảnh trên cùng task (có thể tận dụng `musePool` + `auto-retry` cho từng cảnh lẻ nếu 1 cảnh bị lỗi, không phải làm lại từ đầu).
     2. Sau khi Cảnh $i$ xong (`mp4`), dùng `ffmpeg -sseof -0.1 -i clip_i.mp4 -frames:v 1 -q:v 2 last_frame.jpg` trích khung hình cuối cùng làm ảnh cầu nối.
     3. Gửi Cảnh $i+1$ kèm `last_frame.jpg` (`first_frame: true`) + giữ `reference_images` nhân vật gốc (nếu có) để nối tiếp mượt mà.
     4. Sau khi đủ các cảnh, ghép tất cả bằng `ffmpeg` (re-encode đồng bộ codec/fps/audio hoặc `concat` filter) thành 1 file `.mp4` duy nhất lưu vào `MEDIA_DIR`, cập nhật `media` và `duration_sec` tổng.
     5. Cập nhật `SKILL.md` và unit test trong `src/lib/gateway.test.ts`.
2. **Proxy Pool đa IP + Auto-failover:** Cho nhập nhiều HTTP proxy US, tự chia đều 3–4 acc/IP, tự ping sức khỏe định kỳ và tự chuyển acc sang IP dự phòng khi 1 IP chết.
3. **Cảnh báo Telegram / Webhook khi pool cạn acc LIVE:** Gửi thông báo khi số acc `ready` giảm dưới ngưỡng (ví dụ < 3 acc) để kịp bổ sung lô `.txt` mới vào `batches/`.
