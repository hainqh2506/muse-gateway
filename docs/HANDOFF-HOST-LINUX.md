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
  - Trần clip video mỗi ngày cho từng API key: `dailyLimit` ở cùng chỗ đó, không đặt thì theo `MUSE_KEY_DAILY_LIMIT` (mặc định 100, 0 = không giới hạn). Số đếm ở `<MUSE_DATA_DIR>/data/key-usage.json`, đặt lại lúc 00:00 giờ máy chủ; vượt thì `429` `daily_limit`.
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
  - Muse để lại khung chờ rồi đứng yên (không vòng quay, chữ không đổi qua hai lần tải lại) thì tải lại xem lần cuối ở khoảng 330 giây và bỏ lượt ở khoảng 6 phút, thay vì hơn 11 phút; clip dài hơn 15 giây thì mốc này là 24 giây cho mỗi giây video. Trong 10 phút sau đó pool ưu tiên tài khoản khác. Mốc nằm trong `TIMING` của `videoCard.ts`; lượt tốt chậm nhất từng đo là 338 giây với clip 15 giây.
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

### E. Video nhiều cảnh (`scenes`)
`POST /v1/tasks` nhận `scenes` (1–8 cảnh, mỗi cảnh 4–15 giây), tạo lần lượt từng cảnh rồi ghép thành một mp4 liền mạch. Hợp đồng API và ví dụ nằm trong `GET /SKILL.md`; phần dưới dành cho người vận hành và sửa mã.
- **Mã nguồn:** [src/lib/taskInput.ts](src/lib/taskInput.ts) đọc và kiểm request; [src/lib/sceneRunner.ts](src/lib/sceneRunner.ts) chạy từng cảnh, thử lại, làm lại, chạy tiếp; [src/lib/videoStitch.ts](src/lib/videoStitch.ts) gọi ffmpeg, đo chỗ nối và ghép; test ở [src/lib/scenes.test.ts](src/lib/scenes.test.ts) (Muse giả, ffmpeg thật).
- **Cách nối:** chọn khung nét nhất trong 0,5 giây cuối, cắt cảnh đúng tại đó, gửi khung đó làm khung đầu cảnh sau. Clip về thì đo độ giống (SSIM đã bù sáng), bỏ khung trùng, chỉnh màu nhẹ nếu lệch. Độ giống dưới `MUSE_SCENE_MATCH_MIN` (mặc định 0,7) thì làm lại cảnh đúng một lần, vẫn lệch thì chuyển cảnh mờ và ghi `join.kind: "dissolve"`.
- **Khung hình đích** lấy theo cảnh đầu tiên xong; clip khác tỷ lệ bị cắt mép và có `note`. Tiếng trộn ở 48 kHz theo mốc khung hình nên không trôi dần; cảnh không có tiếng thì chèn im lặng. Cảnh nhỏ tiếng được kéo lên gần cảnh to nhất (tối đa 12 dB, không vượt đỉnh), cảnh to hạ tối đa 6 dB khi cần.
- **Hàng đợi:** cả video chiếm một chỗ. Trạng thái từng cảnh nằm trong `tasks.json`, ảnh đầu vào ở `<MUSE_DATA_DIR>/data/scenes/<task>/`, nên gateway khởi động lại là tự làm tiếp từ cảnh dở (tối đa 5 lần khởi động lại cho một video). Clip của video chưa ghép xong không bị lượt dọn file đụng tới. Ảnh đầu vào giữ tới `MUSE_MEDIA_TTL_HOURS` sau khi xong để còn làm lại được từng cảnh.
- **Tải máy:** lúc ghép dùng ffmpeg tối đa 4 luồng.
- **Chưa kiểm với Muse thật** (mới thử bằng Muse giả và clip có sẵn): Muse có bám khung đầu không, ngưỡng 0,7 có hợp không, có tuân lời dặn không nhạc nền không. Theo dõi `join` của vài video đầu; dòng log `[Scenes] … không theo khung đầu (…)` cho biết độ giống đo được.

---

## 2. Quy trình Deploy trên Máy Phụ (Linux 24/7)

### Yêu cầu môi trường trên máy phụ
- Ubuntu/Debian Linux, **Node.js >= 20.9**, **Google Chrome** (hoặc Chromium), **Tailscale** (khuyên dùng để các máy nội bộ gọi vào ổn định) hoặc `cloudflared`.
- Muốn dùng `scenes`: **ffmpeg** và **ffprobe** có `libx264`, `aac` (gói `ffmpeg` của Ubuntu/Debian là đủ). Service không thấy lệnh thì đặt `MUSE_FFMPEG_PATH`, `MUSE_FFPROBE_PATH`. Thiếu thì chỉ request có `scenes` bị từ chối (`501`), việc khác chạy bình thường.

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

1. **Proxy Pool đa IP + Auto-failover:** Cho nhập nhiều HTTP proxy US, tự chia đều 3–4 acc/IP, tự ping sức khỏe định kỳ và tự chuyển acc sang IP dự phòng khi 1 IP chết.
2. **Cảnh báo Telegram / Webhook khi pool cạn acc LIVE:** Gửi thông báo khi số acc `ready` giảm dưới ngưỡng (ví dụ < 3 acc) để kịp bổ sung lô `.txt` mới vào `batches/`.
