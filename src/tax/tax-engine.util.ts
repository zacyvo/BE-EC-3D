import {
  INDUSTRY_GROUPS,
  PIT_REDUCTION,
  PLATFORM_PIT_RATE,
  PLATFORM_PIT_REDUCED_FROM,
  PLATFORM_VAT_RATE,
  TAX_FREE_THRESHOLD,
  TaxActivity,
  TaxChannel,
  TaxFormType,
  TaxIndustryGroup,
} from './tax.constants';

export type LedgerRowType = 'SALE' | 'RETURN' | 'EXTERNAL' | 'ADJUSTMENT';

/** Một dòng trong bảng kê doanh thu — nguồn gốc của mọi con số trên tờ khai. */
export interface LedgerRow {
  date: Date;
  type: LedgerRowType;
  channel: TaxChannel;
  activity: TaxActivity;
  group: TaxIndustryGroup;
  /** Mã đơn / mã đơn sàn / ghi chú nguồn. */
  ref: string;
  description: string;
  /** Âm với hàng bán bị trả lại và điều chỉnh giảm. */
  amount: number;
  /** Đơn không có ngày giao — đang dùng ngày đặt. */
  dateEstimated?: boolean;
}

export interface TaxLine {
  activity: TaxActivity;
  group: TaxIndustryGroup;
  revenue: number;
  vatRate: number;
  vat: number;
  pitRate: number;
  /** Doanh thu được trừ (tối đa 1 tỷ/năm) trước khi tính TNCN. */
  deduction: number;
  pitBeforeReduction: number;
  /** Giảm 30% theo NQ 43/2026/QH16. */
  pitReduction: number;
  pit: number;
  withheldVat: number;
  withheldPit: number;
}

export interface TaxTotals {
  revenue: number;
  vat: number;
  deduction: number;
  pitBeforeReduction: number;
  pitReduction: number;
  pit: number;
  withheldVat: number;
  withheldPit: number;
  /** Số tiền phải nộp theo tờ khai này (GTGT + TNCN). */
  payable: number;
  /** Thuế sàn đã nộp thay nhưng không phải nộp (doanh thu ≤ 1 tỷ) → được hoàn / bù trừ. */
  overpaidVat: number;
  overpaidPit: number;
}

export interface TaxComputation {
  lines: TaxLine[];
  totals: TaxTotals;
  /** "Bạn còn được tiếp tục trừ … đồng" — chỉ có ở 01/CNKD. */
  deductionCarry: number;
  /** Doanh thu sàn đã khấu trừ: không kê trên 01/CNKD nhưng vẫn tính vào ngưỡng 1 tỷ. */
  platformRevenue: number;
}

const round = (n: number) => Math.round(n);
export const sumAmounts = (rows: { amount: number }[]) => rows.reduce((s, r) => s + r.amount, 0);

/** Thuế sàn đã khấu trừ — ƯỚC TÍNH theo tỷ lệ luật định; số đúng nằm trên chứng từ khấu trừ của sàn. */
export function estimateWithheld(rows: LedgerRow[]): { vat: number; pit: number } {
  let vat = 0;
  let pit = 0;
  for (const r of rows) {
    if (r.activity !== TaxActivity.PLATFORM_WITHHELD) continue;
    vat += round(r.amount * PLATFORM_VAT_RATE);
    const reduced = r.date >= PLATFORM_PIT_REDUCED_FROM && PIT_REDUCTION.years.includes(vnYear(r.date));
    pit += round(r.amount * PLATFORM_PIT_RATE * (reduced ? 1 - PIT_REDUCTION.rate : 1));
  }
  return { vat: Math.max(0, vat), pit: Math.max(0, pit) };
}

export interface PlatformWithheld {
  vat: number;
  pit: number;
  /** Số đơn lấy đúng số sàn khấu trừ (từ Đối soát sàn). */
  actualOrders: number;
  actualVat: number;
  actualPit: number;
  /** Số dòng bảng kê còn phải ước tính (đơn chưa có dữ liệu thanh toán, doanh thu nhập tay…). */
  estimatedRows: number;
}

/**
 * Thuế sàn đã khấu trừ: đơn có dữ liệu thanh toán của sàn (marketplace_settlements) lấy đúng số sàn
 * trừ, phần còn lại ước tính. Số của sàn là số cuối của đơn, nên dòng trả hàng của đơn đó không trừ thêm.
 */
export function platformWithheld(rows: LedgerRow[], actual: Map<string, { vat: number; pit: number }>): PlatformWithheld {
  const out = { vat: 0, pit: 0, actualOrders: 0, actualVat: 0, actualPit: 0, estimatedRows: 0 };
  const counted = new Set<string>();
  const estimate: LedgerRow[] = [];
  for (const r of rows) {
    if (r.activity !== TaxActivity.PLATFORM_WITHHELD) continue;
    const known = (r.type === 'SALE' || r.type === 'RETURN') && actual.get(`${r.channel}:${r.ref}`);
    if (known) {
      if (r.type === 'SALE' && !counted.has(r.ref)) {
        counted.add(r.ref);
        out.actualOrders += 1;
        out.actualVat += known.vat;
        out.actualPit += known.pit;
      }
      continue;
    }
    estimate.push(r);
    out.estimatedRows += 1;
  }
  const est = estimateWithheld(estimate);
  return { ...out, vat: out.actualVat + est.vat, pit: out.actualPit + est.pit };
}

function vnYear(d: Date): number {
  return new Date(d.getTime() + 7 * 3600_000).getUTCFullYear();
}

const ACTIVITY_ORDER = [TaxActivity.FIXED, TaxActivity.PLATFORM_SELF, TaxActivity.PLATFORM_WITHHELD];

/** Gộp bảng kê theo (hoạt động × nhóm ngành) — mỗi nhóm một dòng trên tờ khai. */
function groupLines(rows: LedgerRow[]): TaxLine[] {
  const map = new Map<string, TaxLine>();
  for (const r of rows) {
    const key = `${r.activity}|${r.group}`;
    let line = map.get(key);
    if (!line) {
      const rule = INDUSTRY_GROUPS[r.group];
      line = {
        activity: r.activity,
        group: r.group,
        revenue: 0,
        vatRate: rule.vatRate,
        vat: 0,
        pitRate: rule.pitRate,
        deduction: 0,
        pitBeforeReduction: 0,
        pitReduction: 0,
        pit: 0,
        withheldVat: 0,
        withheldPit: 0,
      };
      map.set(key, line);
    }
    line.revenue += r.amount;
  }
  return Array.from(map.values())
    .map((l) => ({ ...l, revenue: Math.max(0, round(l.revenue)) }))
    .filter((l) => l.revenue > 0)
    .sort(
      (a, b) =>
        ACTIVITY_ORDER.indexOf(a.activity) - ACTIVITY_ORDER.indexOf(b.activity) ||
        INDUSTRY_GROUPS[a.group].code - INDUSTRY_GROUPS[b.group].code,
    );
}

function totalsOf(lines: TaxLine[]): TaxTotals {
  const sum = (k: keyof TaxLine) => lines.reduce((s, l) => s + (l[k] as number), 0);
  const vat = sum('vat');
  const pit = sum('pit');
  return {
    revenue: sum('revenue'),
    vat,
    deduction: sum('deduction'),
    pitBeforeReduction: sum('pitBeforeReduction'),
    pitReduction: sum('pitReduction'),
    pit,
    withheldVat: sum('withheldVat'),
    withheldPit: sum('withheldPit'),
    payable: vat + pit,
    overpaidVat: 0,
    overpaidPit: 0,
  };
}

/** Chia một tổng cho các dòng theo tỷ lệ doanh thu; phần lẻ dồn vào dòng cuối để tổng luôn khớp. */
function allocate(total: number, lines: TaxLine[], set: (l: TaxLine, v: number) => void) {
  const base = lines.reduce((s, l) => s + l.revenue, 0);
  let left = round(total);
  lines.forEach((l, i) => {
    const part = i === lines.length - 1 ? left : base > 0 ? round((total * l.revenue) / base) : 0;
    set(l, part);
    left -= part;
  });
}

/**
 * Mẫu 01/TKN-CNKD cho HKD doanh thu ≤ 1 tỷ: chỉ thông báo doanh thu, không khai số thuế phải nộp
 * (ghi chú của mẫu). Thuế sàn đã khấu trừ vì vậy là số nộp thừa (NĐ 68/2026 Điều 12 khoản 1).
 */
export function computeRevenueNotice(rows: LedgerRow[], withheld: { vat: number; pit: number }): TaxComputation {
  const lines = groupLines(rows);
  const platform = lines.filter((l) => l.activity === TaxActivity.PLATFORM_WITHHELD);
  allocate(withheld.vat, platform, (l, v) => (l.withheldVat = v));
  allocate(withheld.pit, platform, (l, v) => (l.withheldPit = v));
  const totals = totalsOf(lines);
  return {
    lines,
    totals: { ...totals, overpaidVat: totals.withheldVat, overpaidPit: totals.withheldPit },
    deductionCarry: 0,
    platformRevenue: platform.reduce((s, l) => s + l.revenue, 0),
  };
}

export interface QuarterlyInput {
  /** Bảng kê của phần doanh thu khai kỳ này. */
  rows: LedgerRow[];
  year: number;
  /** Doanh thu tự khai (không qua sàn khấu trừ) đã phát sinh trong năm TRƯỚC phần khai kỳ này. */
  priorSelfRevenue: number;
  /** Doanh thu cả năm tính đến hết kỳ (mọi kênh) — xét điều kiện giảm 30% (≤ 10 tỷ). */
  cumulativeRevenue: number;
}

/**
 * Mẫu 01/CNKD, phương pháp thuế suất × doanh thu:
 *   GTGT = doanh thu × tỷ lệ GTGT;  TNCN = (doanh thu − phần còn được trừ của 1 tỷ) × thuế suất, giảm 30%.
 * Mức trừ 1 tỷ ưu tiên nhóm thuế suất TNCN cao nhất ("phương án có lợi nhất", NĐ 68 Điều 4 khoản 3).
 */
export function computeQuarterly(input: QuarterlyInput): TaxComputation {
  const selfRows = input.rows.filter((r) => r.activity !== TaxActivity.PLATFORM_WITHHELD);
  const platformRevenue = round(sumAmounts(input.rows) - sumAmounts(selfRows));
  const lines = groupLines(selfRows);

  let remaining = Math.max(0, TAX_FREE_THRESHOLD - Math.max(0, round(input.priorSelfRevenue)));
  for (const l of [...lines].sort((a, b) => b.pitRate - a.pitRate)) {
    l.deduction = Math.min(l.revenue, remaining);
    remaining -= l.deduction;
  }
  const reduction =
    PIT_REDUCTION.years.includes(input.year) && input.cumulativeRevenue <= PIT_REDUCTION.revenueLimit
      ? PIT_REDUCTION.rate
      : 0;
  for (const l of lines) {
    l.vat = round(l.revenue * l.vatRate);
    l.pitBeforeReduction = round((l.revenue - l.deduction) * l.pitRate);
    l.pitReduction = round(l.pitBeforeReduction * reduction);
    l.pit = l.pitBeforeReduction - l.pitReduction;
  }
  return { lines, totals: totalsOf(lines), deductionCarry: remaining, platformRevenue };
}

/** Một ô cần nhập trên cổng thuế: mã chỉ tiêu + giá trị. */
export interface FormField {
  code: string;
  label: string;
  value: number;
}

/** Mã dòng của mẫu 01/TKN-CNKD: [08] địa điểm cố định, [09] nền tảng TMĐT/nền tảng số. */
export const tknRowCode = (activity: TaxActivity) => (activity === TaxActivity.FIXED ? '[08]' : '[09]');

/** Chữ cái dòng trong mục I / II của mẫu 01/CNKD. */
export const CNKD_ROW_LETTER: Record<TaxIndustryGroup, string> = {
  [TaxIndustryGroup.DISTRIBUTION]: 'a',
  [TaxIndustryGroup.SERVICE]: 'b',
  [TaxIndustryGroup.MANUFACTURING]: 'd',
  [TaxIndustryGroup.OTHER]: 'e',
};

export function lineFields(formType: TaxFormType, line: TaxLine): FormField[] {
  if (formType === TaxFormType.TKN_CNKD) {
    return [
      { code: '(2)', label: 'Tổng doanh thu', value: line.revenue },
      { code: '(6)', label: 'Doanh thu chịu thuế TNCN', value: line.revenue },
      ...(line.activity === TaxActivity.PLATFORM_WITHHELD
        ? [
            { code: '(11)', label: 'Thuế GTGT sàn đã khấu trừ, nộp thay', value: line.withheldVat },
            { code: '(12)', label: 'Thuế TNCN sàn đã khấu trừ, nộp thay', value: line.withheldPit },
          ]
        : []),
    ];
  }
  return [
    { code: '[11]', label: 'Tổng doanh thu', value: line.revenue },
    { code: '[14]', label: 'Thuế GTGT phải nộp', value: line.vat },
    { code: '[15]', label: 'Doanh thu chịu thuế TNCN', value: line.revenue },
    { code: '[16]', label: 'Doanh thu được trừ', value: line.deduction },
    { code: '[17]', label: 'Thuế TNCN phải nộp (sau giảm)', value: line.pit },
  ];
}
