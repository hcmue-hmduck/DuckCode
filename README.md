# DuckCode

DuckCode là bản tùy biến cá nhân của [Visual Studio Code – Open Source](https://github.com/microsoft/vscode) (dựa trên phiên bản 1.150), dùng **Claude, Codex và Antigravity** trong cùng một khung chat. Agent sửa file nào thì thay đổi hiện xanh/đỏ ngay trong editor để bạn chọn **Keep** hoặc **Undo**.

> Dự án đang phát triển, hiện chạy từ source và mới được thử trên macOS (Apple Silicon). DuckCode không phải sản phẩm của Microsoft, Anthropic, OpenAI hay Google.

## Tính năng

- **Ba agent, ba tab:** mỗi agent có chat, model và tài khoản riêng.
- **Inline diff:** xem thay đổi ngay trong file, Keep/Undo từng chỗ hoặc tất cả.
- **Restore:** rê chuột vào một prompt đã gửi và bấm ↶ để đưa file về trước prompt đó. Diff của prompt liền trước hiện lại, kể cả khi đã Keep. Đổi ý thì bấm **Redo**.
- **Hàng chờ:** gửi tiếp khi agent đang chạy, các prompt sẽ lần lượt được xử lý. `Alt+Enter` để chen ngang.
- **Gọn hơn:** bỏ Copilot Chat, khảo sát, voice, trang chào mừng và các theme ít dùng; có sẵn Tokyo Night và Material Icon Theme. Extension được cài từ [Open VSX](https://open-vsx.org).
- **Nhẹ hơn khi dùng agent:** tiến trình Claude tự tắt sau 10 phút không dùng, đọc lịch sử Codex tốn ít RAM hơn nhiều.

## Cần có

- Node.js đúng phiên bản trong [.nvmrc](.nvmrc), [pnpm](https://pnpm.io) và [các công cụ để build VS Code](https://github.com/microsoft/vscode/wiki/How-to-Contribute#prerequisites).
- Tài khoản của agent bạn muốn dùng:

| Agent | Cần cài |
|---|---|
| Claude | Không bắt buộc. Nếu máy có extension Claude Code, DuckCode dùng bản đi kèm extension đó |
| Codex | Không bắt buộc. Nếu máy có extension Codex, DuckCode dùng bản đi kèm extension đó |
| Antigravity | CLI `agy`; nếu không tìm thấy thì tab Antigravity không hiện |

## Chạy

```bash
git clone --depth 1 https://github.com/hcmue-hmduck/DuckCode.git
cd DuckCode
pnpm install
pnpm run build-fast
./scripts/code.sh
```

Mở kèm một thư mục: `./scripts/code.sh /đường/dẫn/dự-án`.

## Hạn chế đã biết

- Chưa có bản đóng gói, nên mở chậm và tốn RAM hơn VS Code tải về.
- Khung chat còn tốn CPU khi agent đang trả lời.
- Restore chưa hiện lại diff của file bị đổi tên.

Việc sắp làm nằm trong [PLAN.md](PLAN.md).

## Giấy phép

Phát hành theo giấy phép [MIT](LICENSE.txt), như Code - OSS. Copyright (c) Microsoft Corporation.

Material Icon Theme ([giấy phép](extensions/theme-material-icons/LICENSE.txt)) và Tokyo Night ([giấy phép](extensions/theme-defaults/themes/tokyo-night-altsynt.LICENSE.txt)) thuộc về tác giả của chúng. Các thành phần khác: [ThirdPartyNotices.txt](ThirdPartyNotices.txt).
