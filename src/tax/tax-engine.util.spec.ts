import { TaxActivity, TaxIndustryGroup } from './tax.constants';
import { computeQuarterly, computeRevenueNotice, estimateWithheld, LedgerRow } from './tax-engine.util';
import {
  buildObligations,
  buildPeriod,
  daysUntil,
  formatVnDay,
  nextWorkingDay,
  ObligationInput,
  parseVnDay,
  vnDate,
} from './tax-period.util';

const M = 1_000_000;
const START = parseVnDay('2026-07-15');

function row(amount: number, extra: Partial<LedgerRow> = {}): LedgerRow {
  return {
    date: parseVnDay('2026-11-10'),
    type: 'SALE',
    channel: 'WEBSITE',
    activity: TaxActivity.FIXED,
    group: TaxIndustryGroup.MANUFACTURING,
    ref: '#1',
    description: '',
    amount,
    ...extra,
  };
}
const shopee = (amount: number, day = '2026-11-10') =>
  row(amount, {
    channel: 'SHOPEE',
    activity: TaxActivity.PLATFORM_WITHHELD,
    group: TaxIndustryGroup.DISTRIBUTION,
    date: parseVnDay(day),
  });

describe('kỳ khai và hạn nộp', () => {
  const obligations = (extra: Partial<ObligationInput> = {}) =>
    buildObligations({
      year: 2026,
      businessStart: START,
      quarterlyRevenue: [0, 0, 100 * M, 200 * M],
      previousYearRevenue: 0,
      forceQuarterly: false,
      ...extra,
    }).map((o) => `${o.periodKey} ${o.formType} ${formatVnDay(o.statutoryDeadline)}→${formatVnDay(o.deadline)}`);

  it('HKD mới ra kinh doanh 15/7/2026, ≤ 1 tỷ: một thông báo 6 tháng cuối năm, hạn 31/01/2027 dời sang thứ Hai', () => {
    expect(obligations()).toEqual(['2026-H2 TKN_CNKD 31/01/2027→01/02/2027']);
  });

  it('mới ra kinh doanh trong 6 tháng đầu năm: hai thông báo', () => {
    expect(obligations({ businessStart: parseVnDay('2026-02-10') })).toEqual([
      '2026-H1 TKN_CNKD 31/07/2026→31/07/2026',
      '2026-H2 TKN_CNKD 31/01/2027→01/02/2027',
    ]);
  });

  it('các năm sau ≤ 1 tỷ: một thông báo cả năm', () => {
    expect(obligations({ year: 2027 })).toEqual(['2027-YEAR TKN_CNKD 31/01/2028→31/01/2028']);
  });

  it('đúng 1 tỷ vẫn là thông báo doanh thu; hơn 1 đồng là khai quý', () => {
    expect(obligations({ quarterlyRevenue: [0, 0, 400 * M, 600 * M] })).toHaveLength(1);
    expect(obligations({ quarterlyRevenue: [0, 0, 400 * M, 600 * M + 1] })).toEqual([
      '2026-Q4 CNKD 31/01/2027→01/02/2027',
    ]);
  });

  it('vượt 1 tỷ từ quý nào thì khai từ quý đó đến hết năm', () => {
    const o = buildObligations({
      year: 2027,
      businessStart: START,
      quarterlyRevenue: [300 * M, 800 * M, 100 * M, 0],
      previousYearRevenue: 500 * M,
      forceQuarterly: false,
    });
    expect(o.map((x) => [x.periodKey, x.firstOverThreshold])).toEqual([
      ['2027-Q2', true],
      ['2027-Q3', false],
      ['2027-Q4', false],
    ]);
  });

  it('năm trước trên 1 tỷ hoặc admin tự chọn: khai quý từ đầu năm', () => {
    expect(obligations({ year: 2027, previousYearRevenue: 1001 * M, quarterlyRevenue: [0, 0, 0, 0] })).toHaveLength(4);
    expect(obligations({ forceQuarterly: true }).map((x) => x.slice(0, 7))).toEqual(['2026-Q3', '2026-Q4']);
  });

  it('mới ra kinh doanh đầu năm, vượt 1 tỷ trong quý III: vẫn phải nộp thông báo 6 tháng đầu năm', () => {
    const o = obligations({ businessStart: parseVnDay('2026-02-10'), quarterlyRevenue: [200 * M, 200 * M, 700 * M, 0] });
    expect(o.map((x) => x.slice(0, 7))).toEqual(['2026-H1', '2026-Q3', '2026-Q4']);
  });

  it('không có nghĩa vụ cho năm trước khi kinh doanh', () => {
    expect(obligations({ year: 2025 })).toEqual([]);
  });

  it('ranh giới kỳ theo giờ Việt Nam', () => {
    const p = buildPeriod(2026, 'H2', START);
    expect(p.from.toISOString()).toBe('2026-07-14T17:00:00.000Z');
    expect(p.to.toISOString()).toBe('2026-12-31T17:00:00.000Z');
  });

  it('hạn rơi vào 30/4–1/5 và cuối tuần được dời qua hết', () => {
    // 30/4/2027 là thứ Sáu, 1/5 thứ Bảy, 2/5 Chủ nhật.
    expect(formatVnDay(nextWorkingDay(vnDate(2027, 4, 30)))).toBe('03/05/2027');
  });

  it('đếm ngày theo lịch VN, không theo 24 giờ', () => {
    expect(daysUntil(vnDate(2027, 2, 1), new Date('2027-01-31T16:59:00Z'))).toBe(1);
    expect(daysUntil(vnDate(2027, 2, 1), new Date('2027-01-31T17:00:00Z'))).toBe(0);
    expect(daysUntil(vnDate(2027, 2, 1), new Date('2027-02-02T17:00:00Z'))).toBe(-2);
  });
});

describe('thuế sàn khấu trừ (ước tính)', () => {
  it('1% GTGT + 0,5% TNCN trên doanh thu hàng hoá', () => {
    expect(estimateWithheld([shopee(145_000, '2026-09-01'), row(999 * M)])).toEqual({ vat: 1450, pit: 725 });
  });
  it('từ 29/10/2026 TNCN khấu trừ giảm 30%', () => {
    expect(estimateWithheld([shopee(M, '2026-10-28')])).toEqual({ vat: 10_000, pit: 5_000 });
    expect(estimateWithheld([shopee(M, '2026-10-29')])).toEqual({ vat: 10_000, pit: 3_500 });
  });
});

describe('01/TKN-CNKD (≤ 1 tỷ)', () => {
  it('chỉ kê doanh thu; thuế sàn đã nộp thay là số nộp thừa', () => {
    const c = computeRevenueNotice([row(200 * M), row(-5 * M, { type: 'RETURN' }), shopee(50 * M)], { vat: 500_000, pit: 250_000 });
    expect(c.lines.map((l) => [l.activity, l.revenue, l.vat, l.pit, l.withheldVat, l.withheldPit])).toEqual([
      [TaxActivity.FIXED, 195 * M, 0, 0, 0, 0],
      [TaxActivity.PLATFORM_WITHHELD, 50 * M, 0, 0, 500_000, 250_000],
    ]);
    expect(c.totals).toMatchObject({ revenue: 245 * M, payable: 0, overpaidVat: 500_000, overpaidPit: 250_000 });
  });

  it('không có doanh thu: tờ khai 0 đồng hợp lệ', () => {
    const c = computeRevenueNotice([], { vat: 0, pit: 0 });
    expect(c.lines).toEqual([]);
    expect(c.totals.revenue).toBe(0);
  });

  it('thuế khấu trừ chia cho nhiều dòng sàn vẫn cộng đúng tổng', () => {
    const c = computeRevenueNotice(
      [shopee(M), { ...shopee(2 * M), group: TaxIndustryGroup.MANUFACTURING }],
      { vat: 10_001, pit: 10 },
    );
    expect(c.lines.reduce((s, l) => s + l.withheldVat, 0)).toBe(10_001);
    expect(c.lines.reduce((s, l) => s + l.withheldPit, 0)).toBe(10);
  });
});

describe('01/CNKD (> 1 tỷ)', () => {
  const calc = (rows: LedgerRow[], priorSelfRevenue: number, extra = {}) =>
    computeQuarterly({ rows, year: 2026, priorSelfRevenue, cumulativeRevenue: priorSelfRevenue + 600 * M, ...extra });

  it('GTGT trên toàn bộ doanh thu quý; TNCN trên phần vượt 1 tỷ, giảm 30%', () => {
    const c = calc([row(600 * M)], 700 * M);
    expect(c.lines[0]).toMatchObject({
      vat: 18 * M,
      deduction: 300 * M,
      pitBeforeReduction: 4_500_000,
      pitReduction: 1_350_000,
      pit: 3_150_000,
    });
    expect(c.totals.payable).toBe(21_150_000);
    expect(c.deductionCarry).toBe(0);
  });

  it('mức trừ 1 tỷ dùng cho nhóm thuế suất cao trước', () => {
    const c = calc([row(400 * M), row(400 * M, { group: TaxIndustryGroup.DISTRIBUTION })], 500 * M);
    const by = Object.fromEntries(c.lines.map((l) => [l.group, l]));
    expect(by.MANUFACTURING).toMatchObject({ deduction: 400 * M, pit: 0 });
    expect(by.DISTRIBUTION).toMatchObject({ deduction: 100 * M, pit: 1_050_000 });
  });

  it('chưa dùng hết 1 tỷ thì phần còn lại chuyển kỳ sau', () => {
    expect(calc([row(200 * M)], 0).deductionCarry).toBe(800 * M);
  });

  it('doanh thu sàn đã khấu trừ không kê và không bị tính thuế lần nữa', () => {
    const c = calc([row(100 * M), shopee(900 * M)], 0);
    expect(c.lines).toHaveLength(1);
    expect(c.platformRevenue).toBe(900 * M);
    expect(c.totals.revenue).toBe(100 * M);
  });

  it('ngoài 2026–2027 hoặc trên 10 tỷ: không giảm 30%', () => {
    expect(calc([row(600 * M)], 1000 * M, { year: 2028 }).totals.pitReduction).toBe(0);
    expect(calc([row(600 * M)], 1000 * M, { cumulativeRevenue: 10_001 * M }).totals.pitReduction).toBe(0);
  });
});

