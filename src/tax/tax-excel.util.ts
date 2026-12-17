import * as XLSX from 'xlsx';
import { ACTIVITY_LABELS, CHANNEL_LABELS, FORM_LABELS, INDUSTRY_GROUPS, TaxFormType } from './tax.constants';
import { LedgerRow } from './tax-engine.util';
import { TaxDeclaration } from './schemas/tax-declaration.schema';
import { formatVnDay } from './tax-period.util';

const MONEY = '#,##0';
const DAY_MS = 86_400_000;
const TYPE_LABELS: Record<LedgerRow['type'], string> = {
  SALE: 'Bán hàng',
  RETURN: 'Trả hàng',
  EXTERNAL: 'Nhập tay theo tháng',
  ADJUSTMENT: 'Điều chỉnh',
};

function sheet(rows: (string | number)[][], widths: number[]): XLSX.WorkSheet {
  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws['!cols'] = widths.map((wch) => ({ wch }));
  for (const key of Object.keys(ws)) {
    if (key[0] !== '!' && ws[key].t === 'n') ws[key].z = MONEY;
  }
  return ws;
}

/** Hồ sơ lưu / gửi kế toán: tờ khai, bảng kê từng dòng doanh thu, tổng theo kênh. */
export function buildDeclarationWorkbook(d: TaxDeclaration, ledger: LedgerRow[]): Buffer {
  const isNotice = d.formType === TaxFormType.TKN_CNKD;
  const version = d.amendmentNo ? `Bổ sung lần thứ ${d.amendmentNo}` : 'Lần đầu';
  const lastDay = new Date(d.periodTo.getTime() - DAY_MS);

  const head: (string | number)[][] = [
    [FORM_LABELS[d.formType]],
    ['Người nộp thuế', d.taxpayer.name],
    ['Mã số thuế', d.taxpayer.taxCode],
    ['Kỳ', `${d.periodLabel} (${formatVnDay(d.periodFrom)} – ${formatVnDay(lastDay)})`],
    ['Lần khai', version],
    ['Hạn nộp', formatVnDay(d.deadline)],
    ...(d.submission ? [['Mã giao dịch', d.submission.transactionCode], ['Ngày nộp', formatVnDay(d.submission.submittedAt)]] : []),
    [],
  ];
  const lines: (string | number)[][] = isNotice
    ? [
        ['Hoạt động', 'Nhóm ngành nghề', '(2) Tổng doanh thu', '(6) Doanh thu chịu thuế TNCN', '(11) GTGT đã khấu trừ', '(12) TNCN đã khấu trừ'],
        ...d.lines.map((l) => [ACTIVITY_LABELS[l.activity], INDUSTRY_GROUPS[l.group].label, l.revenue, l.revenue, l.withheldVat, l.withheldPit]),
        ['Tổng cộng', '', d.totals.revenue, d.totals.revenue, d.totals.withheldVat, d.totals.withheldPit],
      ]
    : [
        ['Hoạt động', 'Nhóm ngành nghề', '[11] Tổng doanh thu', '[14] Thuế GTGT phải nộp', '[15] Doanh thu chịu thuế TNCN', '[16] Doanh thu được trừ', 'TNCN trước giảm', 'TNCN được giảm 30%', '[17] TNCN phải nộp'],
        ...d.lines.map((l) => [ACTIVITY_LABELS[l.activity], INDUSTRY_GROUPS[l.group].label, l.revenue, l.vat, l.revenue, l.deduction, l.pitBeforeReduction, l.pitReduction, l.pit]),
        ['Tổng cộng', '', d.totals.revenue, d.totals.vat, d.totals.revenue, d.totals.deduction, d.totals.pitBeforeReduction, d.totals.pitReduction, d.totals.pit],
        [],
        ['Tổng số thuế phải nộp', '', d.totals.payable],
        ['Doanh thu còn được trừ chuyển kỳ sau', '', d.deductionCarry],
        ['Doanh thu qua sàn đã khấu trừ (không kê trên mẫu này)', '', d.platformRevenue],
      ];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet([...head, ...lines], [58, 48, 22, 24, 26, 24, 18, 20, 20]), 'Tờ khai');
  XLSX.utils.book_append_sheet(
    wb,
    sheet(
      [
        ['Ngày', 'Loại', 'Kênh', 'Mã đơn / nguồn', 'Diễn giải', 'Nhóm ngành nghề', 'Số tiền', 'Ghi chú'],
        ...ledger.map((r) => [
          formatVnDay(new Date(r.date)),
          TYPE_LABELS[r.type],
          CHANNEL_LABELS[r.channel],
          r.ref,
          r.description,
          INDUSTRY_GROUPS[r.group].label,
          r.amount,
          r.dateEstimated ? 'Tính theo ngày đặt' : '',
        ]),
        ['Tổng cộng', '', '', '', '', '', ledger.reduce((s, r) => s + r.amount, 0), ''],
      ],
      [12, 20, 24, 22, 40, 48, 16, 22],
    ),
    'Bảng kê doanh thu',
  );
  XLSX.utils.book_append_sheet(
    wb,
    sheet(
      [['Kênh bán', 'Số dòng', 'Doanh thu'], ...d.bySource.map((s) => [s.label, s.count, s.amount])],
      [28, 10, 18],
    ),
    'Theo kênh bán',
  );
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

export function workbookFilename(d: TaxDeclaration): string {
  const form = d.formType === TaxFormType.TKN_CNKD ? '01-TKN-CNKD' : '01-CNKD';
  return `${form}_${d.periodKey}${d.amendmentNo ? `_bo-sung-${d.amendmentNo}` : ''}.xlsx`;
}
