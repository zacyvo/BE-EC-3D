import { TAX_FREE_THRESHOLD, TaxFormType, TaxPeriodType } from './tax.constants';

/**
 * Kỳ khai thuế và hạn nộp — hàm thuần. Mọi mốc ngày theo giờ Việt Nam (UTC+7, không đổi giờ mùa hè);
 * server trên Render chạy UTC nên KHÔNG dùng new Date(y, m, d).
 */
const VN_OFFSET_MS = 7 * 3600_000;
const DAY_MS = 86_400_000;

/** 00:00 giờ VN của ngày y-m-d (m: 1–12; tràn tháng/ngày được chuẩn hoá). */
export function vnDate(year: number, month: number, day: number): Date {
  return new Date(Date.UTC(year, month - 1, day) - VN_OFFSET_MS);
}

export function vnParts(date: Date): { year: number; month: number; day: number; weekday: number } {
  const d = new Date(date.getTime() + VN_OFFSET_MS);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), weekday: d.getUTCDay() };
}

/** "2026-07-15" (hoặc ISO) → 00:00 giờ VN của ngày đó. */
export function parseVnDay(value: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!m) throw new Error(`Ngày không hợp lệ: ${value}`);
  return vnDate(Number(m[1]), Number(m[2]), Number(m[3]));
}

export function formatVnDay(date: Date): string {
  const { year, month, day } = vnParts(date);
  return `${String(day).padStart(2, '0')}/${String(month).padStart(2, '0')}/${year}`;
}

export function quarterOf(date: Date): number {
  return Math.ceil(vnParts(date).month / 3);
}

/** Ngày nghỉ lễ dương lịch cố định (tháng-ngày). Tết âm lịch không tính — giao diện có ghi chú. */
const FIXED_HOLIDAYS = new Set(['1-1', '4-30', '5-1', '9-2']);

/** Hạn trùng ngày nghỉ → ngày làm việc kế tiếp (NĐ 252/2026, khoản 7 Điều 3). */
export function nextWorkingDay(date: Date): Date {
  let d = date;
  for (;;) {
    const { month, day, weekday } = vnParts(d);
    if (weekday !== 0 && weekday !== 6 && !FIXED_HOLIDAYS.has(`${month}-${day}`)) return d;
    d = new Date(d.getTime() + DAY_MS);
  }
}

/** Số ngày lịch (giờ VN) từ `now` đến `deadline`; âm = đã quá hạn. */
export function daysUntil(deadline: Date, now: Date): number {
  const a = vnParts(now);
  const b = vnParts(deadline);
  return Math.round((Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / DAY_MS);
}

export interface TaxPeriod {
  periodKey: string;
  year: number;
  periodType: TaxPeriodType;
  label: string;
  /** Bao gồm. */
  from: Date;
  /** Không bao gồm — 00:00 ngày kế tiếp ngày cuối kỳ. */
  to: Date;
  /** Hạn theo luật (ngày cuối cùng). */
  statutoryDeadline: Date;
  /** Hạn thực tế sau khi dời khỏi cuối tuần / ngày lễ. */
  deadline: Date;
}

const PERIOD_MONTHS: Record<TaxPeriodType, [number, number]> = {
  YEAR: [1, 12],
  H1: [1, 6],
  H2: [7, 12],
  Q1: [1, 3],
  Q2: [4, 6],
  Q3: [7, 9],
  Q4: [10, 12],
};

const PERIOD_LABELS: Record<TaxPeriodType, (y: number) => string> = {
  YEAR: (y) => `Năm ${y}`,
  H1: (y) => `6 tháng đầu năm ${y}`,
  H2: (y) => `6 tháng cuối năm ${y}`,
  Q1: (y) => `Quý I/${y}`,
  Q2: (y) => `Quý II/${y}`,
  Q3: (y) => `Quý III/${y}`,
  Q4: (y) => `Quý IV/${y}`,
};

/** Ngày cuối của tháng liền sau kỳ: 31/7 cho 6 tháng đầu năm, 31/1 năm sau cho năm / 6 tháng cuối năm,
 * ngày cuối tháng đầu quý sau cho quý — cùng một công thức. */
export function buildPeriod(year: number, periodType: TaxPeriodType, businessStart: Date): TaxPeriod {
  const [firstMonth, lastMonth] = PERIOD_MONTHS[periodType];
  const start = vnDate(year, firstMonth, 1);
  const statutoryDeadline = vnDate(year, lastMonth + 2, 0);
  return {
    periodKey: `${year}-${periodType}`,
    year,
    periodType,
    label: PERIOD_LABELS[periodType](year),
    from: businessStart > start ? businessStart : start,
    to: vnDate(year, lastMonth + 1, 1),
    statutoryDeadline,
    deadline: nextWorkingDay(statutoryDeadline),
  };
}

export function parsePeriodKey(key: string): { year: number; periodType: TaxPeriodType } | null {
  const m = /^(\d{4})-(YEAR|H1|H2|Q[1-4])$/.exec(key);
  return m ? { year: Number(m[1]), periodType: m[2] as TaxPeriodType } : null;
}

export interface TaxObligation extends TaxPeriod {
  formType: TaxFormType;
  /** HKD mới ra kinh doanh trong năm (ô đánh dấu riêng trên mẫu 01/TKN-CNKD). */
  newBusiness: boolean;
  /** Quý đầu tiên phải khai thuế do doanh thu luỹ kế vượt 1 tỷ giữa năm. */
  firstOverThreshold: boolean;
}

export interface ObligationInput {
  year: number;
  businessStart: Date;
  /** Doanh thu thực tế (mọi kênh, gồm cả sàn) theo quý 1..4 của năm. */
  quarterlyRevenue: [number, number, number, number];
  previousYearRevenue: number;
  /** Admin tự xác định trên 1 tỷ từ đầu năm. */
  forceQuarterly: boolean;
}

/** Quý (1–4) bắt đầu phải khai 01/CNKD, hoặc null khi cả năm chỉ phải thông báo doanh thu. */
export function quarterlyFrom(input: ObligationInput): { quarter: number; crossed: boolean } | null {
  const { year, businessStart, quarterlyRevenue, previousYearRevenue, forceQuarterly } = input;
  const startYear = vnParts(businessStart).year;
  const firstQuarter = year === startYear ? quarterOf(businessStart) : 1;
  if (forceQuarterly || (year > startYear && previousYearRevenue > TAX_FREE_THRESHOLD)) {
    return { quarter: firstQuarter, crossed: false };
  }
  let cumulative = 0;
  for (let q = 1; q <= 4; q++) {
    cumulative += quarterlyRevenue[q - 1];
    if (cumulative > TAX_FREE_THRESHOLD) return { quarter: q, crossed: true };
  }
  return null;
}

/**
 * Các hồ sơ phải nộp cho một năm (NĐ 68/2026 Điều 8, 9, 10):
 *  - Doanh thu ≤ 1 tỷ: thông báo doanh thu 1 lần/năm (31/01 năm sau); HKD mới ra kinh doanh trong
 *    6 tháng đầu năm thông báo 2 lần (31/7 và 31/01); mới ra trong 6 tháng cuối năm: 1 lần (31/01).
 *  - Vượt 1 tỷ: khai thuế theo quý kể từ quý luỹ kế vượt 1 tỷ.
 */
export function buildObligations(input: ObligationInput): TaxObligation[] {
  const { year, businessStart } = input;
  const start = vnParts(businessStart);
  if (year < start.year) return [];
  const newBusiness = year === start.year;
  const period = (type: TaxPeriodType) => buildPeriod(year, type, businessStart);
  const notice = (type: TaxPeriodType): TaxObligation => ({
    ...period(type),
    formType: TaxFormType.TKN_CNKD,
    newBusiness,
    firstOverThreshold: false,
  });

  const quarterly = quarterlyFrom(input);
  const out: TaxObligation[] = [];
  const startedFirstHalf = newBusiness && start.month <= 6;
  // Thông báo 6 tháng đầu năm vẫn phải nộp khi đến 30/6 chưa vượt 1 tỷ, dù sau đó có vượt.
  if (startedFirstHalf && (!quarterly || quarterly.quarter > 2)) out.push(notice('H1'));

  if (quarterly) {
    for (let q = quarterly.quarter; q <= 4; q++) {
      out.push({
        ...period(`Q${q}` as TaxPeriodType),
        formType: TaxFormType.CNKD,
        newBusiness,
        firstOverThreshold: quarterly.crossed && q === quarterly.quarter,
      });
    }
  } else {
    out.push(notice(newBusiness ? 'H2' : 'YEAR'));
  }
  return out;
}
