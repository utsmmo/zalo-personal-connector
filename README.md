# zalo-personal-connector

Kết nối **tài khoản Zalo cá nhân** với phần mềm của bạn: đăng nhập bằng QR, nhận và gửi tin, ảnh, file, sticker, thả cảm xúc, thu hồi, kết bạn, nhóm, đồng bộ lịch sử chat. Xây trên [zca-js](https://www.npmjs.com/package/zca-js).

> **Rủi ro:** đây là API không chính thức. Zalo có thể hạn chế hoặc khóa tài khoản. Đừng gửi hàng loạt cho người lạ, và nên thử bằng số phụ trước.

Thư viện tự lo phần dễ mất tin: kết nối lại khi rớt, thay kết nối bị "im" mà không mất tin, 5 phút một lần hỏi lại Zalo các tin mới nhất để nhận bù tin thiếu, không lưu trùng tin.

## Cài đặt

Cần Node.js 22.15 trở lên.

```
npm install github:utsmmo/zalo-personal-connector
```

Chạy thử ngay (đăng nhập, xem tin đến, gửi tin từ cửa sổ lệnh):

```
git clone https://github.com/utsmmo/zalo-personal-connector
cd zalo-personal-connector
npm ci
npm run demo
```

Mở `data/qr.png`, quét bằng ứng dụng Zalo. Sau đó gõ `<thread_id> <nội dung>` để gửi tin.

## Cách 1: gọi thẳng trong dự án Node.js

Bạn đưa vào một đối tượng `hub`: thư viện gọi nó khi có việc xảy ra, bạn lưu vào đâu tùy ý.

```js
import { createConnector, zaloAdapter } from 'zalo-personal-connector'

const hub = {
  // Lúc khởi động: các tài khoản cần đăng nhập lại.
  accounts: async () => db.accounts(), // [{ channel_id, session, proxy }]
  status: async (id, s) => { /* có s.session thì lưu; s.clear_session thì xóa; s.qr là ảnh QR */ },
  message: async (id, m) => { /* tin mới */ },
  history: async (id, h) => { /* tin cũ: h.messages */ return { imported: h.messages?.length ?? 0 } },
  ack: async (id, a) => { /* đã nhận, đã xem */ },
}

const zalo = createConnector({ hub, zalo: zaloAdapter, token: 'khong-dung-toi' })
await zalo.boot()                 // đăng nhập lại các tài khoản đã lưu
zalo.login('shop-1', null)        // tài khoản mới: QR về qua hub.status

const [status, body] = await zalo.send({
  message_id: crypto.randomUUID(), channel_id: 'shop-1', thread_id: '123456', text: 'Chào bạn',
})
```

`channel_id` là mã bạn tự đặt cho mỗi tài khoản Zalo. `thread_id` là id người dùng Zalo, hoặc `group:<id>` với nhóm.

Mẫu chạy được đầy đủ: [examples/demo.js](examples/demo.js).

### Các hàm

Trừ `boot`, `login`, `restore` và `logout`, mỗi hàm trả về `[mã trạng thái, dữ liệu]`, mã giống HTTP (200 là được, 409 `not_connected` là chưa kết nối).

| Hàm | Việc |
|---|---|
| `boot()` | Đăng nhập lại mọi tài khoản `hub.accounts()` trả về |
| `login(id, proxy)` | Đăng nhập mới bằng QR |
| `restore({ channel_id, session, proxy })` | Đăng nhập lại một tài khoản bằng phiên đã lưu |
| `logout(id)` | Ngắt tài khoản (bạn tự xóa phiên đã lưu) |
| `send({ message_id, channel_id, thread_id, text, attachments, quote })` | Gửi tin; `attachments`: `[{ name, url, mime }]` |
| `recall({ channel_id, thread_id, msg_id, cli_msg_id })` | Thu hồi tin mình gửi |
| `react({ channel_id, thread_id, msg_id, cli_msg_id, emoji })` | Thả cảm xúc, `''` để gỡ |
| `seen({ channel_id, thread_id })` / `typing(...)` | Báo "Đã xem" / "đang soạn tin" |
| `sync(id, { from_ms })` | Lấy lịch sử chat từ điện thoại (điện thoại phải online và xác nhận) |
| `action(id, tên, tham số)` | Xem bảng dưới |

| `action` | Tham số |
|---|---|
| `find` | `{ phone }` |
| `friends` | |
| `add_friend` | `{ user_id, message, alias }`, cách nhau ít nhất 30 giây |
| `accept_friend`, `remove_friend`, `friend_status` | `{ user_id }` |
| `group_members` | `{ thread_id: 'group:<id>' }` |
| `stickers` | `{ keyword }` |

### `hub` nhận gì

`accounts`, `status`, `message`, `history`, `ack` là bắt buộc. Còn lại không cần thì bỏ.

| Hàm | Dữ liệu |
|---|---|
| `status(id, s)` | `status`: `qr_required` (kèm `qr`, ảnh data URL), `connected`, `offline`, `proxy_failed`, `needs_login`; có thể kèm `session`, `clear_session`, `display_name`, `account_id` |
| `message(id, m)` | `msg_id`, `cli_msg_id`, `thread_id`, `from_me` (gửi từ điện thoại), `text`, `attachments`, `ts`, `sender_name`, `contact_name`, `contact_avatar`, `contact_phone`, `quote`, `meta`, `caught_up` (tin nhận bù), `friend_request` |
| `history(id, h)` | `messages`, `catch_up`, `done`, `error`, `friends`, `labels`; trả về `{ imported }` |
| `ack(id, a)` | `msg_id`, `status`: `delivered` hoặc `read` |
| `sent(id, s)` | Mã Zalo của tin vừa gửi: `message_id`, `msg_id`, `cli_msg_id` (cần để thu hồi). `part: true` là phần thêm, khi một lần gửi tách thành nhiều tin |
| `revoked(id, r)` | `msg_id` của tin bị thu hồi |
| `reaction(id, r)` | `msg_id`, `user_id` (`me` là mình), `emoji` |
| `friend(id, f)` | `user_id` vừa thành bạn bè |
| `phones(id, list)` | `[{ user_id, phone }]` |
| `pin(id, p)` | Ghim, bỏ ghim |
| `file(url)` | Trả về `{ data: Buffer, mime }` để gửi thành ảnh/file thật, `null` để gửi dạng link |

**Hãy bỏ qua tin có `msg_id` đã lưu**: sau khi khởi động lại, tin cũ có thể được báo thêm lần nữa. Hàm `hub` báo lỗi thì thư viện tự thử lại.

## Cách 2: chạy riêng, nối qua HTTP

Dùng khi dự án không viết bằng Node.js.

```
CONNECTOR_TOKEN=<chuỗi bí mật> HUB_URL=http://127.0.0.1:8080 npm start
```

Các biến khác xem [.env.example](.env.example) (chương trình không tự đọc `.env`; dùng `node --env-file=.env src/index.js`). Có sẵn `Dockerfile`. Mọi lệnh gọi, cả hai chiều, có `Authorization: Bearer <CONNECTOR_TOKEN>`. Ở cách này `channel_id` phải là UUID.

**Phần mềm của bạn gọi vào đây** (cổng 8095), nội dung như bảng hàm ở trên:

| | |
|---|---|
| `POST /accounts/:id/login` | `{ proxy }` |
| `DELETE /accounts/:id` | |
| `POST /send`, `/recall`, `/react`, `/seen`, `/typing` | |
| `POST /accounts/:id/sync` | `{ from_ms }` |
| `POST /accounts/:id/actions/:tên` | |

**Phần mềm của bạn cần có** (ở `HUB_URL`), nội dung như bảng `hub`:

- `GET /internal/zalo-personal/accounts`
- `POST /internal/zalo-personal/:id/` + `status`, `messages`, `history`, `ack`, `sent`, `revoked`, `reaction`, `friend`, `phones`, `pin`
- `GET /media/...`: file đính kèm bạn lưu, nếu muốn gửi thành ảnh/file thật

Trả `204` nếu không có gì để trả lời; `history` trả `{ "imported": n }`.

## Bảo mật

- `session` chính là quyền đăng nhập vào Zalo. Mã hóa khi lưu, không đưa lên git.
- Không mở cổng 8095 ra internet.
- `proxy` nhận `http://`, `https://` hoặc `socks5://`; mỗi tài khoản nên giữ nguyên một proxy.

## Kiểm tra

```
npm test
```
