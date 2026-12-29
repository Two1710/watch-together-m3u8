# Rạp Chung — Watch Together M3U8

Web xem phim chung theo thời gian thực phát từ nguồn **HLS (`.m3u8`)**, xây dựng bằng **Node.js + Express + WebSocket (`ws`) + `hls.js`**, sẵn sàng deploy 1-click lên **Render** hoặc tự chạy trên máy/VPS.

## Tính năng chính

- **Tạo & tham gia phòng nhanh**: Mã phòng 6 ký tự, link mời trực tiếp `/room/<MÃ>`, tuỳ chọn mật khẩu phòng và chế độ công khai.
- **Đồng bộ phát chính xác**: Ước lượng độ trễ đồng hồ máy chủ (ping/pong RTT), tự động điều chỉnh tốc độ mượt khi lệch nhẹ (`0.35s – 1.8s`) và seek tức thì khi lệch lớn hoặc khi có lệnh tua/phát/tạm dừng.
- **Trình phát HLS đầy đủ (`hls.js` + Safari native)**: Chọn chất lượng video (`Auto`, `1080p`, `720p`…), chọn track âm thanh, nạp phụ đề cục bộ `.srt`/`.vtt` (tự chuyển đổi SRT sang WebVTT ngay trên trình duyệt).
- **Proxy vượt CORS an toàn (`/api/hls-proxy`)**: Tự viết lại đường dẫn tương đối/tuyệt đối trong playlist `.m3u8` (bao gồm `#EXT-X-KEY`, `#EXT-X-MAP`, `#EXT-X-MEDIA`), chặn địa chỉ IP nội bộ/loopback/metadata chống SSRF.
- **Trải nghiệm xem chung**: Danh sách tập (tự chuyển tập kế tiếp), quyền chủ phòng (chuyển chủ phòng tự động khi chủ cũ rời đi), chat trực tiếp, biểu cảm nổi trên màn hình và chế độ rạp rộng.

## Chạy trên máy cá nhân / VPS

Yêu cầu: **Node.js >= 20**.

```bash
npm install
npm start
```

Mở trình duyệt tại `http://localhost:8080`.

### Biến môi trường

| Biến | Mặc định | Mô tả |
| --- | --- | --- |
| `PORT` | `8080` | Cổng HTTP & WebSocket (Render tự cấp tự động) |
| `ENABLE_HLS_PROXY` | `true` | Đặt `false` nếu muốn tắt endpoint `/api/hls-proxy` |

## Deploy lên Render

1. Đẩy repository này lên GitHub.
2. Vào [Render Dashboard](https://dashboard.render.com) → **New +** → **Blueprint** (hoặc **Web Service**).
3. Chọn repository này — Render sẽ tự đọc file `render.yaml`:
   - **Runtime**: `Node`
   - **Build Command**: `npm install --omit=dev`
   - **Start Command**: `npm start`
   - **Health Check Path**: `/api/health`
4. Bấm **Apply / Create Web Service** và dùng link `https://<ten-service>.onrender.com`.

> Lưu ý trên gói Render Free: service sẽ tự ngủ sau khoảng 15 phút không có kết nối (lần mở lại đầu tiên mất ~30–50 giây và các phòng lưu trong RAM sẽ khởi tạo mới). Trong lúc có người xem trong phòng, kết nối WebSocket giữ service hoạt động bình thường.

## Chạy kiểm thử tự động

```bash
npm test
```
