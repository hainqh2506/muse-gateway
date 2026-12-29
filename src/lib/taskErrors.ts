// Mã lỗi cho máy đọc, đi kèm câu lỗi dạng chữ của task. Chỉ gán mã khi câu lỗi
// nói rõ; không chắc thì là `internal`, để bên gọi không xử lý nhầm.

export type TaskErrorCode =
  | 'content_blocked'
  | 'geo_blocked'
  | 'no_account'
  | 'timeout'
  | 'invalid_input'
  | 'no_media'
  | 'media_fetch_failed'
  | 'internal';

const RULES: [TaskErrorCode, RegExp][] = [
  [
    'geo_blocked',
    /not available in your (region|country|area|location)|unavailable in your (region|country)|unsupported (region|country)|geo.?block|chặn vùng|(không khả dụng|bị hạn chế) tại (vùng|khu vực|quốc gia)/i,
  ],
  [
    'content_blocked',
    /(content|usage|safety|community) (policy|policies|guidelines|standards)|violat\w*\b.{0,40}(policy|policies|guideline|standard|terms)|vi phạm.{0,30}(chính sách|tiêu chuẩn|quy định|nguyên tắc)|blocked by.{0,20}(safety|policy|moderation)/i,
  ],
  [
    'no_account',
    /không có tài khoản muse nào|chưa có cookie nào|không tìm thấy (session|tài khoản pin)|phiên đăng nhập muse.*hết hạn|usage limit|hết lượt|hết hạn mức/i,
  ],
  ['media_fetch_failed', /không lấy được file kết quả/i],
  ['no_media', /muse returned no media/i],
  ['invalid_input', /prompt rỗng|thread không hợp lệ|no reference images could be decoded/i],
  ['timeout', /timeout|timed out|hết thời gian/i],
];

export function taskErrorCode(message: string): TaskErrorCode {
  return RULES.find(([, pattern]) => pattern.test(message))?.[0] ?? 'internal';
}
