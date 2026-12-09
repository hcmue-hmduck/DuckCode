<p align="center"><img src="resources/duckcode/logo.svg" width="160" alt="DuckCode"></p>

# DuckCode

DuckCode là bản tùy biến cá nhân của [Visual Studio Code – Open Source](https://github.com/microsoft/vscode) (dựa trên phiên bản 1.150), dùng **Claude, Codex và Antigravity** trong cùng một khung chat. Agent sửa file nào thì thay đổi hiện xanh/đỏ ngay trong editor để bạn chọn **Keep** hoặc **Undo**.

> Dự án đang phát triển, mới được thử trên macOS (Apple Silicon). DuckCode không phải sản phẩm của Microsoft, Anthropic, OpenAI hay Google.

## Tính năng

- **Ba agent, ba biểu tượng trên thanh chat:** mở lên là Antigravity, bấm để đổi; mỗi agent có chat, model và tài khoản riêng.
- **Inline diff:** xem thay đổi ngay trong file, Keep/Undo từng chỗ hoặc tất cả.
- **Restore:** rê chuột vào một prompt đã gửi và bấm ↶ để đưa file về trước prompt đó. Diff của prompt liền trước hiện lại, kể cả khi đã Keep. Đổi ý thì bấm **Redo**.
- **Hạn mức trên thanh trạng thái:** mỗi agent một biểu tượng ở góc phải dưới; rê chuột vào để xem tài khoản, gói và phần trăm đã dùng của từng giới hạn (5 giờ, tuần…) cùng giờ reset.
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
| Antigravity | CLI `agy`; nếu không tìm thấy thì biểu tượng Antigravity không hiện |

## Chạy

```bash
git clone --depth 1 https://github.com/hcmue-hmduck/DuckCode.git
cd DuckCode
pnpm install
pnpm run build-fast
./scripts/code.sh
```

Mở kèm một thư mục: `./scripts/code.sh /đường/dẫn/dự-án`.

## Đóng gói

```bash
./scripts/package-duckcode.sh
```

Lệnh này tạo `DuckCode.dmg` cho máy Mac dùng chip Apple, nằm cạnh thư mục DuckCode.

## Skill dùng chung

Đặt skill vào `~/.agents/skills/<tên>/SKILL.md`, cả ba agent sẽ tự đọc.

## Hạn chế đã biết

- Bản đóng gói chưa có chứng chỉ của Apple, nên chỉ chạy ngay trên máy đã build.
- Khung chat tốn CPU hơn extension Claude trong VS Code khi agent đang trả lời.
- Restore chưa hiện lại diff của file bị đổi tên.

Việc sắp làm nằm trong [PLAN.md](PLAN.md).

## Giấy phép

Phát hành theo giấy phép [MIT](LICENSE.txt), như Code - OSS. Copyright (c) Microsoft Corporation.

Material Icon Theme ([giấy phép](extensions/theme-material-icons/LICENSE.txt)) và Tokyo Night ([giấy phép](extensions/theme-defaults/themes/tokyo-night-altsynt.LICENSE.txt)) thuộc về tác giả của chúng. Các thành phần khác: [ThirdPartyNotices.txt](ThirdPartyNotices.txt).
