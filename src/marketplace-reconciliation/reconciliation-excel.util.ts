import * as XLSX from 'xlsx';
import { WALLET_GROUP_LABELS, WalletGroup } from './reconciliation.constants';
import type { MarketplaceReconciliationService } from './marketplace-reconciliation.service';
import { ORDER_STATUS_LABELS } from './marketplace-reconciliation.service';

type MonthView = Awaited<ReturnType<MarketplaceReconciliationService['month']>>;

const MONEY = '#,##0';

function sheet(rows: (string | number)[][], widths: number[]): XLSX.WorkSheet {
  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws['!cols'] = widths.map((wch) => ({ wch }));
  for (const key of Object.keys(ws)) {
    if (key[0] !== '!' && ws[key].t === 'n') ws[key].z = MONEY;
  }
  return ws;
}

const dateTime = (d: Date) =>
  new Date(d).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', dateStyle: 'short', timeStyle: 'short' });

/** Gửi kế toán / lưu hồ sơ: tổng hợp tháng, từng đơn Shopee đã thanh toán, giao dịch ví. */
export function buildReconciliationWorkbook(v: MonthView): Buffer {
  const label = `Tháng ${String(v.month).padStart(2, '0')}/${v.year}`;
  const s = v.summary;
  const wb = XLSX.utils.book_new();

  XLSX.utils.book_append_sheet(
    wb,
    sheet(
      [
        [`Đối soát Shopee — ${label} (theo ngày tiền về)`],
        [],
        ['Số đơn đã thanh toán', s.count],
        ['Khách trả', s.buyerTotal],
        ['Giá trị hàng', s.productAmount],
        ['Phí cố định', s.fees.commission],
        ['Phí dịch vụ', s.fees.service],
        ['Phí thanh toán', s.fees.transaction],
        ['Phí tiếp thị liên kết', s.fees.affiliate],
        ['Thuế GTGT sàn khấu trừ', s.withholding.vat],
        ['Thuế TNCN sàn khấu trừ', s.withholding.pit],
        ['Doanh thu sàn dùng để khấu trừ (thuế GTGT ÷ 1%)', s.withholding.base],
        ['Điều chỉnh sau thanh toán', s.adjustments],
        ['Shopee đã thanh toán', s.payout],
        [],
        ['Đơn cần xử lý', s.needsAction],
        ['Đơn chưa có chi tiết phí, thuế', s.missingDetail],
        [],
        ['Tiền đơn vào ví Shopee', v.wallet.orderCheck.wallet],
        ['Chênh lệch ví − tổng thanh toán', v.wallet.orderCheck.difference],
        ...v.wallet.groups.map((g) => [WALLET_GROUP_LABELS[g.group as WalletGroup], g.amount]),
      ],
      [48, 18],
    ),
    'Tổng hợp',
  );

  XLSX.utils.book_append_sheet(
    wb,
    sheet(
      [
        [
          'Mã đơn Shopee', 'Ngày tiền về', 'Khách trả', 'Giá trị hàng', 'Phí sàn', 'Thuế GTGT', 'Thuế TNCN',
          'Điều chỉnh', 'Shopee thanh toán', 'Hệ thống ghi đã thanh toán', 'Trạng thái đơn', 'Kết quả', 'Ghi chú',
        ],
        ...v.rows.map((r) => [
          r.orderSn,
          dateTime(r.releasedAt),
          // Chưa có chi tiết: để trống thay vì 0 để không đọc nhầm là phí, thuế bằng 0.
          ...(r.hasDetail
            ? [r.buyerTotal, r.productAmount, r.fees, r.withholdingVat, r.withholdingPit, r.adjustmentTotal]
            : ['', '', '', '', '', '']),
          r.payoutAmount,
          r.systemPaid ?? '',
          r.systemStatus ? ORDER_STATUS_LABELS[r.systemStatus] : 'Chưa có đơn',
          r.acknowledged ? `${r.matchLabel} (đã kiểm tra)` : r.matchLabel,
          [r.hint, r.ack?.note].filter(Boolean).join('. '),
        ]),
      ],
      [20, 16, 14, 14, 12, 12, 12, 12, 16, 18, 14, 26, 60],
    ),
    'Từng đơn',
  );

  XLSX.utils.book_append_sheet(
    wb,
    sheet(
      [
        ['Thời gian', 'Nhóm', 'Loại giao dịch', 'Số tiền', 'Số dư sau', 'Trạng thái', 'Mã đơn', 'Mô tả'],
        ...v.wallet.transactions.map((t) => [
          dateTime(t.occurredAt),
          WALLET_GROUP_LABELS[t.group],
          t.type,
          t.amount,
          t.balanceAfter ?? '',
          t.status ?? '',
          t.orderSn ?? '',
          t.description ?? '',
        ]),
      ],
      [16, 26, 28, 14, 14, 12, 20, 50],
    ),
    'Ví Shopee',
  );
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

export const reconciliationFilename = (year: number, month: number) =>
  `doi-soat-shopee-${year}-${String(month).padStart(2, '0')}.xlsx`;

