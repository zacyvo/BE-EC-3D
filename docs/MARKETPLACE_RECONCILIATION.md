# Đối soát sàn TMĐT (Shopee)

Trang admin **Tài chính & Chứng từ → Đối soát sàn TMĐT** (`/marketplace-reconciliation`, `SUPER_ADMIN` và `ADMIN`).
Backend: `src/marketplace-reconciliation`. Giao diện: `frontend-admin/src/pages/MarketplaceReconciliationPage.tsx`.

So số tiền Shopee thực trả cho từng đơn với đơn trong hệ thống, tách phí sàn và thuế sàn khấu trừ, đối chiếu
ví Shopee. Số thuế sàn khấu trừ thật của từng đơn được dùng cho tờ khai ở **Khai báo thuế**.

## Nguồn dữ liệu (Shopee Open Platform v2, module Payment)

| API | Dùng cho |
|---|---|
| `payment/get_escrow_list` | Đơn đã thanh toán theo ngày tiền về (`release_time_from/to`, tối đa 14 ngày một lần, `page_size` 100, `page_no` từ 1) |
| `payment/get_escrow_detail` | Chi tiết từng đơn: `order_income` gồm phí, thuế, điều chỉnh, `return_order_sn_list` |
| `payment/get_wallet_transaction_list` | Giao dịch ví (`create_time_from/to`, `page_size` 100). Chỉ shop nội địa. `page_no` thử 0, lỗi tham số thì thử 1 |

open.shopee.com chặn đọc tự động. Tên field lấy theo SDK cộng đồng `congminh1254/shopee-sdk`: mọi field
đều optional và có fallback, nhưng **phải đối chiếu với response thật** (mục cuối).

App trên open.shopee.com phải được cấp quyền **Payment**. Thiếu quyền ví thì phần ví báo lỗi riêng
(`walletError`), phần tiền đơn hàng vẫn chạy.

## Lấy dữ liệu (`shopee-settlement-sync.service.ts`)

- Nút "Lấy dữ liệu từ Shopee" lấy tháng đang xem (đến hiện tại nếu là tháng này). Chạy nền, trang hỏi tiến độ mỗi 2 giây.
- Một kênh chỉ một lượt chạy: khoá bằng unique index một phần `{channel}` khi `status: RUNNING`. Lượt không
  cập nhật quá 10 phút (vd. máy chủ khởi động lại giữa chừng) bị đánh FAILED để lượt sau chạy được.
- Chỉ gọi `get_escrow_detail` khi đơn mới, chưa có chi tiết, số tiền hoặc ngày tiền về đổi, hoặc bấm
  "Lấy lại toàn bộ chi tiết" (`force`). Lỗi riêng một đơn (lỗi PERMANENT, vd. `error_not_found`) không làm hỏng cả lượt:
  đơn giữ `hasDetail: false`, lần sau thử lại. Lỗi xác thực, mạng, giới hạn gọi (sau khi đã thử lại) và mọi lỗi
  của danh sách làm lượt FAILED.
- Tự chạy: mỗi `SHOPEE_RECONCILIATION_AUTO_SYNC_HOURS` giờ (mặc định 6, `0` = tắt), lần đầu sau khi khởi động 3 phút,
  lấy 3 ngày gần nhất, chỉ khi Shopee đã kết nối. Không chạy khi `NODE_ENV=test`.

## So khớp (`reconciliation.util.ts`)

Cùng quy tắc với đồng bộ đơn Shopee: Shopee trả tiền thì đơn phải **Đã giao** và "Đã thanh toán" = `escrow_amount`.
Escrow âm, hoặc bằng 0 kèm đơn trả hàng, là hoàn hết cho khách: đơn phải **Đã huỷ** và "Đã thanh toán" = 0.

| Kết quả | Khi nào | Xử lý |
|---|---|---|
| Khớp | đúng trạng thái, lệch dưới 1đ | |
| Thiếu đơn trong hệ thống | chưa đồng bộ, hoặc đang chờ ghép sản phẩm | chọn đơn → "Đồng bộ lại từ Shopee"; đơn chờ ghép thì ghép ở Đồng bộ đơn Shopee |
| Đơn đã bị xoá | đơn bị xoá mềm | kiểm tra lại việc xoá |
| Lệch trạng thái | vd. Shopee đã trả tiền mà đơn còn Đang giao | đồng bộ lại |
| Lệch số tiền | "Đã thanh toán" khác số Shopee trả | đồng bộ lại, hoặc "Đã kiểm tra" kèm ghi chú |

- "Đồng bộ lại từ Shopee" (chỉ `SUPER_ADMIN`, tối đa 100 đơn) đi qua luồng đồng bộ đơn Shopee sẵn có
  (`startSyncByOrderSns`), dùng chung khoá với đồng bộ đơn. Batch ghi tên "Đối soát: n đơn".
- "Đã kiểm tra" lưu người, thời điểm, ghi chú (ghi audit `RECONCILIATION_ACK`). Ghi nhận chỉ còn hiệu lực khi
  kết quả và số "Đã thanh toán" giữ nguyên như lúc kiểm tra. Số đổi thì đơn quay lại mục "Cần xử lý".
- Tháng tính theo **ngày tiền về** (giờ Việt Nam), không theo ngày đặt.
- "Chưa nhận tiền": đơn Shopee Đã giao, đặt từ ngày đầu có dữ liệu đối soát, chưa có tiền về. Quá 14 ngày
  tính tới lần lấy dữ liệu gần nhất thì đánh dấu quá hạn.

## Ví Shopee

Giao dịch được nhóm: tiền đơn hàng, rút về ngân hàng, quảng cáo và tiếp thị liên kết, điều chỉnh, khác.
Bỏ giao dịch FAILED. Tổng "tiền đơn hàng" trong ví được so với tổng Shopee trả theo đơn của tháng; lệch thường
do giao dịch nằm ở ranh giới tháng. Dòng rút tiền dùng để đối chiếu sao kê ngân hàng.

## Liên kết với Khai báo thuế

`TaxRevenueService.platformWithheld` lấy `withholdingVat`, `withholdingPit` của các đơn có `hasDetail: true` để
thay số ước tính 1% / 0,5%. Thứ tự ưu tiên và cách báo lệch sau khi nộp: xem `TAX_DECLARATION.md`.

## Dữ liệu

- `marketplace_settlements`: một bản ghi một đơn (`{channel, orderSn}` unique), số tiền, phí, thuế, `raw` (order_income gốc), `ack`.
- `marketplace_wallet_transactions`: `{channel, transactionId}` unique, số tiền có dấu.
- `marketplace_reconciliation_runs`: lịch sử lượt lấy dữ liệu, lỗi từng đơn.

Index tạo khi khởi động (autoIndex), không cần migration.

## API (`/api/v1/admin/marketplace-reconciliation`)

`GET month?year&month`, `GET unsettled`, `GET excel?year&month`, `POST runs {year, month, force}`, `GET runs/:id`,
`POST|DELETE settlements/:orderSn/ack`, `POST resync-orders {orderSns}` (SUPER_ADMIN).

## Cần xác minh với response thật

- Tên field `order_income`: `withholding_vat_tax`, `withholding_pit_tax`, `order_ams_commission_fee`, `order_adjustment[]`,
  `total_adjustment_amount`, `escrow_amount_after_adjustment`.
- `escrow_release_time` là thời điểm tiền về ví (kỳ vọng: đúng ngày "Đã thanh toán" trên Seller Center).
- `get_wallet_transaction_list`: `transaction_type` là chữ hay số, `money_flow`, `page_no` bắt đầu từ 0 hay 1.
- Tổng phí, thuế một đơn khớp trang "Chi tiết thanh toán" trên Seller Center.

## Chưa làm

TikTok Shop (chưa tích hợp), báo cáo thu nhập của Shopee (`generate_income_report`), đối chiếu tự động với sao kê ngân hàng.

Kiểm thử: `npx jest src/marketplace-reconciliation`, cùng `src/tax` và `src/shopee-sync/open-api`.
