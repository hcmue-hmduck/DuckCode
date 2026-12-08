# Kế hoạch DuckCode

Nguyên tắc: giữ lõi VS Code gần bản gốc để dễ cập nhật, chỉ sửa phần agent và không gỡ thêm tính năng của VS Code.

| Bước | Việc | Xong khi | Trạng thái |
|---|---|---|---|
| 1 | Lưu toàn bộ thay đổi lên GitHub | Có mốc để quay về | Xong |
| 2 | Tìm hiểu cách Antigravity làm restore và inline diff | Có bảng so sánh với DuckCode để chọn điểm cần sửa | Chưa làm |
| 3 | Tự viết lại những điểm đã chọn | Chạy đúng với cả ba agent | Chưa làm |
| 4 | Đo Code - OSS gốc và DuckCode, cùng chạy từ source | Biết phần nào nặng do bản mod, phần nào do chế độ dev | Chưa làm |
| 5 | Đóng gói `DuckCode.app` | Mở được như app thường, đủ ba agent, inline diff và restore | Chưa làm |
| 6 | Đo lại với VS Code; nếu vẫn nặng thì tối ưu khung chat | Có bảng CPU, RAM và thời gian mở | Chưa làm |

## Bước 2: các tình huống cần thử

Thử trong một thư mục nháp, ghi lại cách hoạt động rồi tự viết, không chép code.

1. Restore khi đã Keep và khi chưa Keep.
2. Restore sau khi người dùng tự sửa file mà agent đã sửa.
3. Restore với file được tạo mới, bị xóa hoặc đổi tên.
4. Nhiều prompt sửa chồng lên cùng một file.
5. Sau khi restore: bấm Redo, hoặc gửi prompt mới.

## Bước 5: lưu ý

Bản đóng gói chỉ đăng ký Claude và Codex khi `product.json` khai báo `agentSdks`, nên cần sửa chỗ này trước khi build (`src/vs/platform/agentHost/node/agentHostMain.ts`).
