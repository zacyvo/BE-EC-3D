/**
 * Quy tắc thuế hộ kinh doanh (HKD) dùng cho "Khai báo thuế". Mọi con số pháp lý nằm ở file này —
 * khi luật đổi thì sửa ở đây (xem docs/TAX_DECLARATION.md để biết căn cứ từng giá trị).
 *
 *  - Nghị định 68/2026/NĐ-CP, sửa bởi Nghị định 141/2026/NĐ-CP: ngưỡng 1 tỷ/năm, kỳ khai, hạn nộp.
 *  - Thông tư 89/2026/TT-BTC: mẫu 01/TKN-CNKD (thông báo doanh thu). Thông tư 50/2026: mẫu 01/CNKD.
 *  - Nghị quyết 43/2026/QH16 + Nghị định 398/2026/NĐ-CP: giảm 30% thuế TNCN kỳ 2026, 2027.
 *  - Nghị định 117/2025/NĐ-CP: sàn TMĐT khấu trừ, nộp thay.
 */

/** Doanh thu năm từ mức này trở xuống: không chịu thuế GTGT, không phải nộp thuế TNCN. */
export const TAX_FREE_THRESHOLD = 1_000_000_000;
/** Doanh thu năm trên mức này: từ năm sau bắt buộc tính TNCN theo thu nhập (doanh thu − chi phí). */
export const REVENUE_METHOD_LIMIT = 3_000_000_000;
/** Trên mức này phải khai theo tháng. */
export const QUARTERLY_LIMIT = 50_000_000_000;

/** Giảm thuế TNCN theo NQ 43/2026/QH16 (doanh thu năm không quá 10 tỷ). */
export const PIT_REDUCTION = { years: [2026, 2027], rate: 0.3, revenueLimit: 10_000_000_000 };

/** Thuế sàn TMĐT khấu trừ trên doanh thu bán hàng hoá (NĐ 117/2025). */
export const PLATFORM_VAT_RATE = 0.01;
export const PLATFORM_PIT_RATE = 0.005;
/** Từ ngày này sàn khấu trừ TNCN đã giảm 30% (NĐ 398/2026, Điều 2 khoản 4b) — 29/10/2026, giờ VN. */
export const PLATFORM_PIT_REDUCED_FROM = new Date('2026-10-28T17:00:00.000Z');

/** Nhóm ngành nghề — số thứ tự dùng ở cột (1) của mẫu 01/TKN-CNKD. */
export enum TaxIndustryGroup {
  DISTRIBUTION = 'DISTRIBUTION',
  SERVICE = 'SERVICE',
  MANUFACTURING = 'MANUFACTURING',
  OTHER = 'OTHER',
}

export interface IndustryGroupRule {
  /** Số nhóm theo ghi chú mẫu 01/TKN-CNKD. */
  code: number;
  label: string;
  vatRate: number;
  pitRate: number;
}

export const INDUSTRY_GROUPS: Record<TaxIndustryGroup, IndustryGroupRule> = {
  [TaxIndustryGroup.DISTRIBUTION]: {
    code: 1,
    label: 'Phân phối, cung cấp hàng hóa',
    vatRate: 0.01,
    pitRate: 0.005,
  },
  [TaxIndustryGroup.SERVICE]: {
    code: 2,
    label: 'Dịch vụ, xây dựng không bao thầu nguyên vật liệu',
    vatRate: 0.05,
    pitRate: 0.02,
  },
  [TaxIndustryGroup.MANUFACTURING]: {
    code: 4,
    label: 'Sản xuất, vận tải, dịch vụ có gắn với hàng hóa, xây dựng có bao thầu nguyên vật liệu',
    vatRate: 0.03,
    pitRate: 0.015,
  },
  [TaxIndustryGroup.OTHER]: {
    code: 6,
    label: 'Hoạt động kinh doanh khác',
    vatRate: 0.02,
    pitRate: 0.01,
  },
};

export enum TaxActivity {
  /** [08] / mục I — sản xuất, kinh doanh có địa điểm cố định. */
  FIXED = 'FIXED',
  /** Nền tảng số KHÔNG có đặt hàng + thanh toán (Facebook, Zalo…): tự khai. */
  PLATFORM_SELF = 'PLATFORM_SELF',
  /** Sàn có đặt hàng + thanh toán (Shopee, TikTok Shop): sàn đã khấu trừ, nộp thay. */
  PLATFORM_WITHHELD = 'PLATFORM_WITHHELD',
}

export const ACTIVITY_LABELS: Record<TaxActivity, string> = {
  [TaxActivity.FIXED]: 'Hoạt động sản xuất, kinh doanh có địa điểm kinh doanh cố định',
  [TaxActivity.PLATFORM_SELF]: 'Hoạt động trên nền tảng số không có chức năng đặt hàng và thanh toán',
  [TaxActivity.PLATFORM_WITHHELD]: 'Hoạt động trên sàn TMĐT (sàn đã khấu trừ, nộp thuế thay)',
};

/** Kênh bán: WEBSITE = đơn trên web + đơn admin tạo; còn lại trùng ExternalSource. */
export const TAX_CHANNELS = [
  'WEBSITE',
  'CONTRACT',
  'SHOPEE',
  'TIKTOK',
  'ZALO',
  'FACEBOOK',
  'INSTAGRAM',
  'OTHER',
] as const;
export type TaxChannel = (typeof TAX_CHANNELS)[number];

export const CHANNEL_LABELS: Record<TaxChannel, string> = {
  WEBSITE: 'Website & đơn admin tạo',
  CONTRACT: 'Hợp đồng',
  SHOPEE: 'Shopee',
  TIKTOK: 'TikTok Shop',
  ZALO: 'Zalo',
  FACEBOOK: 'Facebook',
  INSTAGRAM: 'Instagram',
  OTHER: 'Nguồn khác',
};

export interface ChannelRule {
  activity: TaxActivity;
  group: TaxIndustryGroup;
}

/** Mặc định: shop tự in 3D rồi bán → nhóm sản xuất; hàng qua sàn theo nhóm sàn đang khấu trừ. */
export const DEFAULT_CHANNEL_RULES: Record<TaxChannel, ChannelRule> = {
  WEBSITE: { activity: TaxActivity.FIXED, group: TaxIndustryGroup.MANUFACTURING },
  CONTRACT: { activity: TaxActivity.FIXED, group: TaxIndustryGroup.MANUFACTURING },
  SHOPEE: { activity: TaxActivity.PLATFORM_WITHHELD, group: TaxIndustryGroup.DISTRIBUTION },
  TIKTOK: { activity: TaxActivity.PLATFORM_WITHHELD, group: TaxIndustryGroup.DISTRIBUTION },
  ZALO: { activity: TaxActivity.PLATFORM_SELF, group: TaxIndustryGroup.MANUFACTURING },
  FACEBOOK: { activity: TaxActivity.PLATFORM_SELF, group: TaxIndustryGroup.MANUFACTURING },
  INSTAGRAM: { activity: TaxActivity.PLATFORM_SELF, group: TaxIndustryGroup.MANUFACTURING },
  OTHER: { activity: TaxActivity.FIXED, group: TaxIndustryGroup.MANUFACTURING },
};

/** Cách khai GTGT ở quý đầu tiên vượt 1 tỷ — văn bản chưa nói rõ nên để admin/kế toán chọn. */
export enum FirstQuarterScope {
  /** Chỉ khai doanh thu của quý vượt ngưỡng (theo câu chữ "kể từ quý phát sinh doanh thu trên 1 tỷ"). */
  QUARTER_ONLY = 'QUARTER_ONLY',
  /** Khai gộp doanh thu từ đầu năm đến hết quý vượt ngưỡng. */
  CUMULATIVE = 'CUMULATIVE',
}

export enum TaxFilingMode {
  /** Theo doanh thu thực tế: ≤ 1 tỷ thông báo doanh thu, vượt thì khai quý. */
  AUTO = 'AUTO',
  /** Tự xác định trên 1 tỷ ngay từ đầu năm → khai quý từ đầu. */
  QUARTERLY = 'QUARTERLY',
}

export enum TaxFormType {
  /** Thông báo doanh thu / Tờ khai thuế năm (TT 89/2026). */
  TKN_CNKD = 'TKN_CNKD',
  /** Tờ khai thuế theo quý (TT 50/2026). */
  CNKD = 'CNKD',
}

export const FORM_LABELS: Record<TaxFormType, string> = {
  [TaxFormType.TKN_CNKD]: '01/TKN-CNKD — Thông báo doanh thu',
  [TaxFormType.CNKD]: '01/CNKD — Tờ khai thuế',
};

export type TaxPeriodType = 'YEAR' | 'H1' | 'H2' | 'Q1' | 'Q2' | 'Q3' | 'Q4';

export enum TaxDeclarationStatus {
  DRAFT = 'DRAFT',
  /** Admin đã nộp trên cổng thuế và ghi lại mã giao dịch. */
  SUBMITTED = 'SUBMITTED',
  ACCEPTED = 'ACCEPTED',
  REJECTED = 'REJECTED',
}

/** Các mốc nhắc (số ngày trước hạn) qua Zalo Bot. */
export const REMINDER_DAYS = [15, 7, 3, 1, 0];

export const TAX_AUDIT_MODULE = 'tax';
