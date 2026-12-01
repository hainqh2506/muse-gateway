# Chạy Muse Gateway trên Windows an toàn

Ghi chú cho nhánh `linux-local` của fork `hainqh2506/muse-gateway`. Nhánh này chạy được cả Linux lẫn Windows. Phần dưới đây là những điểm cần nhớ riêng khi chạy trên Windows.

## Vì sao Windows cần cẩn thận hơn

Bản gốc (`lynbyte/muse-gateway`, và cả bản cài từ npm) có tính năng chạy lệnh shell theo câu trả lời của Muse. Tính năng này **bật sẵn** (`MUSE_CMD_MODE=auto`): khi câu trả lời có câu kiểu "hãy chạy lệnh này", gateway sẽ chạy lệnh đó qua `cmd.exe`/PowerShell rồi gửi kết quả lên muse.ai. Trên Linux cơ chế này hầu như không chạy được, vì nó gọi `cmd.exe`. **Trên Windows thì nó chạy thật.** Khi đó ai gửi được prompt cho gateway là chạy được lệnh trên máy, gồm người gọi API, client MCP, người chat Telegram, hoặc một đoạn văn bản có cài sẵn lệnh mà model đọc phải.

Trên nhánh này, tính năng đó **tắt sẵn**. Chỉ khi bạn tự đặt `MUSE_CMD_MODE=readonly` hoặc `auto` thì nó mới bật.

## Cách chạy nên dùng: build từ fork

Bản cài bằng `npm i -g muse-gateway` là bản của tác giả gốc. Nó không có các sửa đổi trong fork này: sửa lỗi thêm tài khoản, ảnh 1600 px, `source_task`, đếm media, và các mặc định an toàn. Bản đó cũng được tác giả tự đóng gói trên máy cá nhân, nên không có gì đảm bảo nó giống hệt mã trên GitHub.

Cần có Node.js 22 trở lên và Google Chrome (hoặc Edge). Mở PowerShell:

```powershell
git clone https://github.com/hainqh2506/muse-gateway.git
cd muse-gateway
git checkout linux-local
npm ci
npm run env:merge -- --apply           # tạo .env từ .env.example (mặc định an toàn)
notepad .env                           # bỏ dấu # ở MUSE_DATA_DIR, đặt vd. D:\muse-data
npm run dev                            # http://localhost:3000, chỉ máy này truy cập được
```

Mọi công tắc không có trên dashboard đều nằm trong `.env`: chế độ chạy lệnh shell, thư mục dữ liệu, thời gian giữ file media, sandbox Chrome… `.env.example` liệt kê đủ kèm giá trị mặc định. Sau mỗi lần `git pull`, chạy `npm run env:merge` để xem có key mới không. Lệnh này giữ nguyên giá trị bạn đã đặt, chỉ in tên key, không in giá trị. Muốn đổi một công tắc mà không mở file thì dùng `npm run env:merge -- --set MUSE_CMD_MODE=readonly --apply`. Lệnh này chỉ nhận giá trị hợp lệ và từ chối các key bí mật. `.env` đã nằm trong `.gitignore`.

Dùng cho cá nhân thì như trên là đủ. Muốn chạy bản build (nhanh hơn, ít tốn RAM hơn):

```powershell
npm run build                          # tạo .next\standalone\server.js
$env:MUSE_DATA_DIR = "D:\muse-data"
$env:HOSTNAME = "127.0.0.1"            # BẮT BUỘC: server.js mặc định mở ra cả mạng LAN (0.0.0.0)
$env:PORT = "3000"
node .next\standalone\server.js
```

Không dùng `npm start` (`next start`): dự án build kiểu `standalone`, nên file cần chạy là `server.js` như trên. Lúc build, Next chép một bản `.env` vào `.next\standalone\`, nên sửa `.env` xong phải build lại, hoặc đặt biến trong shell như trên (biến trong shell luôn được ưu tiên hơn). Script đóng gói (`npm run package`) tự xóa bản chép đó, để `.env` của bạn không bao giờ lọt vào gói phát hành. Trên Windows, bước build `standalone` có thể cần bật Developer Mode để tạo được symlink.

Gateway tự tìm Chrome ở `C:\Program Files\Google\Chrome\...`. Nếu Chrome nằm chỗ khác, đặt `$env:MUSE_BROWSER_PATH = "đường\dẫn\chrome.exe"`.

## Nếu vẫn dùng bản npm của tác giả gốc

- Chỉ dùng **v1.0.13 trở lên**. Tránh các bản **≤ v1.0.10**: chúng bị làm rối mã (obfuscate), từng bị Windows Defender gắn cờ `Trojan:Script/Wacatac.B!ml`, và có kèm một đoạn chỉ thị yêu cầu công cụ AI không phân tích code. Tác giả đã gỡ bỏ cả hai từ ngày 22/11/2026.
- Tắt chạy lệnh vĩnh viễn trước khi mở gateway, vì bản gốc vẫn để mặc định `auto`:
  ```powershell
  setx MUSE_CMD_MODE off      # áp dụng cho các cửa sổ terminal mở sau lệnh này
  ```
- Nút **Update** trong dashboard chạy `npm i -g muse-gateway`. Lệnh này chỉ cập nhật bản npm toàn cục, không đụng tới thư mục build từ fork.

## Bảng kiểm tra

| Mục | Nên | Không nên |
|---|---|---|
| Chạy lệnh shell (`MUSE_CMD_MODE`) | `off` (mặc định của nhánh này). Chỉ dùng `readonly` khi thật cần cho client agent chạy cục bộ | `auto` |
| Địa chỉ nghe | `127.0.0.1` (mặc định) | `next dev -H 0.0.0.0` hay `MUSE_BIND=0.0.0.0` trên mạng dùng chung: máy khác trong LAN sẽ đọc được cookie tài khoản qua `/api/sessions/export` |
| Truy cập từ xa | Quick tunnel tự chạy hoặc Tailscale, và bắt buộc có API key | Tunnel "địa chỉ cố định" do tác giả cấp: nó chạy trên tài khoản Cloudflare của họ, nên họ nhìn được traffic |
| Telegram bot | Điền danh sách "Chats được phép". Trên nhánh này, để trống nghĩa là bot không phục vụ ai | Bản gốc để trống thì ai cũng dùng được tài khoản Muse của bạn |
| `server.cjs` (`npm run server`) | Không cần dùng. Đây là phần cũ, trên nhánh này đã khoá chỉ cho localhost | Chạy bản gốc của file này: nó mở CORS cho mọi trang web và trả về cookie |
| Tự khởi động cùng Windows | Chỉ bật khi cần, từ menu hoặc khay hệ thống. Nó ghi `HKCU\...\Run` và một file `.vbs`, bấm lại để gỡ | Tự sửa registry bằng tay |
| Windows Defender | Nếu bị báo, xem lại phiên bản (≤ v1.0.10 là bản bị làm rối mã) | Thêm loại trừ (exclusion) cho cả thư mục |
| Sandbox của Chrome | Giữ bật (mặc định của nhánh này). Chỉ đặt `MUSE_CHROME_NO_SANDBOX=1` khi Chrome không khởi động được | Tắt sandbox mà không có lý do |

## Lưu ý khác

- **Thêm tài khoản:** mỗi lần bấm "Thêm tài khoản", cửa sổ đăng nhập tự xoá cookie cũ trong profile `%TEMP%\muse-login-profile`. Không cần đổi tên thư mục nữa. Bạn tự nhập OTP khi đăng nhập.
- **Dữ liệu nhạy cảm:** `MUSE_DATA_DIR\data\sessions.json` chứa phiên đăng nhập của các tài khoản Muse, và `keys.json` chứa API key. Không chia sẻ hay commit hai file này.
- **File tự hết hạn:** ảnh, video, voice trong `data\media` tự xoá sau 1 tuần (`MUSE_MEDIA_TTL_HOURS=168`). Sau thời gian đó, `source_task` không còn ảnh của task cũ để gửi kèm.
- **Kiểm tra license:** gửi `{key, hwid}` tới `license.storetiki.online`, nhưng chỉ khi bạn đã nhập license key. Ở bản hiện tại license đang tắt, nên không gửi gì.
