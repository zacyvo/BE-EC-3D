# Khai báo thuế (hộ kinh doanh)

Trang admin **Tài chính & Chứng từ → Khai báo thuế** (`/tax`, chỉ `SUPER_ADMIN` và `ADMIN`).
Backend: `src/tax`. Giao diện: `frontend-admin/src/pages/Tax*.tsx`, `components/Tax*.tsx`, `lib/tax.ts`.

## Phạm vi

| Hệ thống tự làm | Người nộp thuế làm |
|---|---|
| Gom doanh thu tính thuế từ mọi kênh | Kiểm tra số liệu |
| Xác định phải khai mẫu nào, kỳ nào, hạn nào | Nộp trên dichvucong.gdt.gov.vn hoặc eTax Mobile |
| Lập bản nháp khi hết kỳ, tính thuế | Nhập mã giao dịch, kết quả, ngày nộp tiền |
| Nhắc hạn qua Zalo Bot (tuỳ chọn) | |
| In mẫu, xuất Excel, báo lệch số liệu sau khi nộp | |

Bước nộp không tự động hoàn toàn được: cổng thuế không có API công khai và yêu cầu captcha, OTP của người nộp
thuế. Không lưu mật khẩu cổng thuế, không tìm cách vượt captcha. Extension Chrome `extension-tax` (ngoài repo này,
xem README của nó) điền số liệu lên cổng và đưa mã hồ sơ về trang tờ khai; người nộp thuế vẫn tự đăng nhập,
kiểm tra, nhập captcha, OTP và bấm nộp. Chưa xuất file XML của HTKK vì chưa có
cấu trúc XML chính thức để đối chiếu.

## Quy tắc nghiệp vụ

Mọi con số pháp lý nằm ở `tax.constants.ts`.

**Kỳ khai** (`tax-period.util.ts`; NĐ 68/2026 sửa bởi NĐ 141/2026)

- Doanh thu năm ≤ 1 tỷ: không nộp GTGT, TNCN. Chỉ thông báo doanh thu, mẫu `01/TKN-CNKD` (TT 89/2026).
  - Hộ mới ra kinh doanh 6 tháng đầu năm: hai lần (31/7 và 31/01 năm sau).
  - Hộ mới ra kinh doanh 6 tháng cuối năm: một lần (31/01 năm sau), kỳ "6 tháng cuối năm".
  - Các năm sau: một lần (31/01 năm sau).
- Vượt 1 tỷ: khai theo quý từ quý luỹ kế vượt 1 tỷ, mẫu `01/CNKD` (TT 50/2026). Hạn nộp tờ khai và tiền
  thuế: ngày cuối tháng đầu quý sau. Năm trước trên 1 tỷ thì năm nay khai quý từ đầu.
- Hạn trùng cuối tuần hoặc 1/1, 30/4, 1/5, 2/9 được dời sang ngày làm việc kế tiếp. Chưa tính Tết âm lịch và
  ngày nghỉ bù.
- Mọi mốc ngày theo giờ Việt Nam (server chạy UTC).

**Doanh thu tính thuế** (`tax-revenue.service.ts`; NĐ 68/2026 Điều 5). Khác "Doanh thu" trên Dashboard:

| Nguồn | Ngày ghi nhận | Số tiền |
|---|---|---|
| Đơn website / admin tạo, `DELIVERED` | `deliveredAt`, thiếu thì `createdAt` | `total` (gồm phí ship) |
| Đơn sàn, `DELIVERED` | `createdAt` (ngày đặt trên sàn) | `subtotal` |
| Trả hàng đã chốt | Ngày chốt hoàn tiền | `−refundAmount` |
| `ExternalRevenue` (gồm hợp đồng SUCCESS) | Ngày cuối tháng | `revenue` |
| Điều chỉnh tay (`tax_adjustments`) | Ngày admin chọn | ± |

Doanh thu trước ngày bắt đầu kinh doanh không đưa vào tờ khai, chỉ cảnh báo.

**Tính thuế** (`tax-engine.util.ts`), phương pháp thuế suất × doanh thu:

- GTGT = doanh thu × tỷ lệ. TNCN = (doanh thu − phần còn lại của mức trừ 1 tỷ) × thuế suất, trừ cho nhóm
  thuế suất cao trước.
- Giảm 30% TNCN năm 2026 và 2027 nếu doanh thu năm ≤ 10 tỷ (NQ 43/2026/QH16, NĐ 398/2026), kèm phụ lục Mẫu 01.
- Doanh thu qua sàn có đặt hàng và thanh toán (Shopee, TikTok Shop): sàn đã khấu trừ và nộp thay. Không kê
  trên `01/CNKD` nhưng vẫn tính vào ngưỡng 1 tỷ. Trên `01/TKN-CNKD` kê ở dòng [09], cột (11), (12).
- Số thuế sàn khấu trừ, theo thứ tự ưu tiên (`platformWithheld` trong `tax-engine.util.ts`):
  1. Admin nhập theo chứng từ khấu trừ của sàn (ghi đè cả kỳ).
  2. Đơn Shopee đã có dữ liệu ở **Đối soát sàn TMĐT** (`marketplace_settlements`, `hasDetail: true`): lấy đúng
     `withholding_vat_tax`, `withholding_pit_tax` Shopee trả về cho đơn đó. Dòng trả hàng của đơn này bị bỏ qua
     vì số của Shopee đã là số sau trả hàng.
  3. Còn lại: ước tính 1% GTGT; 0,5% TNCN, giảm 30% từ 29/10/2026.
  Cả năm ≤ 1 tỷ thì được đề nghị hoàn hoặc bù trừ (mục E). Sau khi nộp, nếu số đối soát mới làm số thuế sàn
  đổi, trang báo lệch (`drift.withheld`). Xem `MARKETPLACE_RECONCILIATION.md`.

## Vòng đời tờ khai

`DRAFT → SUBMITTED → ACCEPTED | REJECTED`; `REJECTED` hoặc ghi nhận nhầm → mở lại `DRAFT`.

- Khoá duy nhất `periodKey + amendmentNo`: lập nhiều lần vẫn một bản.
- Số liệu là ảnh chụp tại `computedAt`, kèm bảng kê từng dòng. Sau khi kỳ kết thúc không có gì tự sửa bản nháp,
  vì admin có thể đã nhập các số đó lên cổng thuế. Dữ liệu thay đổi thì hiện chênh lệch để admin cập nhật.
- Tờ khai đã nộp không sửa được. Có chênh lệch thì lập tờ khai bổ sung lần n.
- Kỳ không còn phải khai (vd. vượt 1 tỷ sau khi đã lập thông báo) được đánh dấu `obsolete`.

## Tự động (`tax-automation.service.ts`)

Chạy 60 giây sau khi khởi động và mỗi giờ. Chỉ hoạt động sau khi admin lưu Thiết lập.

1. Kỳ đã kết thúc mà chưa có tờ khai: lập bản nháp. Bản nháp lập trước khi hết kỳ: tính lại một lần.
2. Nếu bật "Nhắc qua Zalo Bot": nhắn khi có bản nháp mới, trước hạn 15/7/3/1/0 ngày, quá hạn (mỗi tuần một lần),
   chưa nộp tiền, doanh thu đạt 80% và vượt 1 tỷ. Chỉ gửi 8h–20h; `tax_reminders` chống gửi trùng.

Tắt hẳn bằng biến môi trường `TAX_AUTOMATION_ENABLED=false` (không cần đặt gì để bật).

## Chưa hỗ trợ

Khai theo tháng (> 50 tỷ), TNCN theo thu nhập (bắt buộc từ năm sau khi vượt 3 tỷ), giảm 20% tỷ lệ GTGT theo
NQ 204/2025, thuế tiêu thụ đặc biệt, cho thuê bất động sản. Hai trường hợp đầu có cảnh báo trên trang.

## Cần kế toán hoặc cơ quan thuế xác nhận

1. Nhóm ngành của hàng tự in 3D: mặc định "Sản xuất" (3% / 1,5%), không phải "Phân phối" (1% / 0,5%).
   Không ảnh hưởng số thuế khi doanh thu ≤ 1 tỷ.
2. Quý đầu tiên vượt 1 tỷ: khai riêng quý đó (mặc định) hay khai gộp từ đầu năm.
3. Cách kê khai doanh thu phát sinh trước ngày cấp đăng ký hộ kinh doanh.

## Căn cứ

- NĐ 68/2026/NĐ-CP, sửa bởi NĐ 141/2026/NĐ-CP (Điều 3, 4, 5, 8, 9, 10, 12); NĐ 252/2026/NĐ-CP (dời hạn).
- TT 18/2026 (`01/BK-STK`), TT 50/2026 (`01/CNKD`), TT 89/2026 (`01/TKN-CNKD`).
- NQ 43/2026/QH16, NĐ 398/2026/NĐ-CP; NĐ 117/2025/NĐ-CP (sàn khấu trừ).

Kiểm thử: `npx jest src/tax`.
