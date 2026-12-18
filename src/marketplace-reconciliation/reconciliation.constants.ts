/**
 * Đối soát sàn TMĐT — so tiền sàn thực trả cho từng đơn với đơn trong hệ thống.
 * Xem docs/MARKETPLACE_RECONCILIATION.md.
 */

/** Hiện chỉ Shopee có API thanh toán; TikTok Shop chưa tích hợp. */
export enum ReconciliationChannel {
  SHOPEE = 'SHOPEE',
}

export enum MatchStatus {
  /** Đơn có trong hệ thống, đúng trạng thái và đúng số tiền thực nhận. */
  MATCHED = 'MATCHED',
  /** Sàn đã thanh toán nhưng hệ thống chưa có đơn (chưa đồng bộ hoặc đang chờ ghép sản phẩm). */
  MISSING_ORDER = 'MISSING_ORDER',
  /** Đơn đã bị xoá trong hệ thống. */
  ORDER_DELETED = 'ORDER_DELETED',
  /** Sàn đã thanh toán (hoặc đã hoàn hết cho khách) nhưng trạng thái đơn trong hệ thống khác. */
  STATUS_MISMATCH = 'STATUS_MISMATCH',
  /** "Đã thanh toán" của đơn khác số sàn thực trả. */
  AMOUNT_MISMATCH = 'AMOUNT_MISMATCH',
}

export const MATCH_LABELS: Record<MatchStatus, string> = {
  [MatchStatus.MATCHED]: 'Khớp',
  [MatchStatus.MISSING_ORDER]: 'Thiếu đơn trong hệ thống',
  [MatchStatus.ORDER_DELETED]: 'Đơn đã bị xoá',
  [MatchStatus.STATUS_MISMATCH]: 'Lệch trạng thái',
  [MatchStatus.AMOUNT_MISMATCH]: 'Lệch số tiền',
};

export enum ReconciliationRunStatus {
  RUNNING = 'RUNNING',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
}

/** Nhóm giao dịch ví Shopee để đối chiếu với tiền đơn hàng và sao kê ngân hàng. */
export enum WalletGroup {
  ORDER = 'ORDER',
  WITHDRAWAL = 'WITHDRAWAL',
  ADS = 'ADS',
  ADJUSTMENT = 'ADJUSTMENT',
  OTHER = 'OTHER',
}

export const WALLET_GROUP_LABELS: Record<WalletGroup, string> = {
  [WalletGroup.ORDER]: 'Tiền đơn hàng',
  [WalletGroup.WITHDRAWAL]: 'Rút về ngân hàng',
  [WalletGroup.ADS]: 'Quảng cáo, tiếp thị liên kết',
  [WalletGroup.ADJUSTMENT]: 'Điều chỉnh của Shopee',
  [WalletGroup.OTHER]: 'Khác',
};

/** Mã số của transaction_type (theo SDK cộng đồng) → tên, khi Shopee trả số thay vì chữ. */
export const WALLET_TYPE_CODES: Record<number, string> = {
  101: 'ESCROW_VERIFIED_ADD',
  102: 'ESCROW_VERIFIED_MINUS',
  201: 'WITHDRAWAL_CREATED',
  202: 'WITHDRAWAL_COMPLETED',
  203: 'WITHDRAWAL_CANCELLED',
  401: 'ADJUSTMENT_ADD',
  402: 'ADJUSTMENT_MINUS',
  404: 'FBS_ADJUSTMENT_ADD',
  405: 'FBS_ADJUSTMENT_MINUS',
  406: 'ADJUSTMENT_CENTER_ADD',
  407: 'ADJUSTMENT_CENTER_DEDUCT',
  408: 'FSF_COST_PASSING_DEDUCT',
  409: 'PERCEPTION_VAT_TAX_DEDUCT',
  410: 'PERCEPTION_TURNOVER_TAX_DEDUCT',
  450: 'PAID_ADS_CHARGE',
  451: 'PAID_ADS_REFUND',
  452: 'FAST_ESCROW_DISBURSE',
  455: 'AFFILIATE_ADS_SELLER_FEE',
  456: 'AFFILIATE_ADS_SELLER_FEE_REFUND',
  458: 'FAST_ESCROW_DEDUCT',
  459: 'FAST_ESCROW_DISBURSE_REMAIN',
  460: 'AFFILIATE_FEE_DEDUCT',
};

/** Đơn đã hoàn thành quá số ngày này mà chưa thấy tiền về → nhắc kiểm tra. */
export const UNSETTLED_ALERT_DAYS = 14;
/** Chênh lệch dưới mức này (đồng) coi như khớp — làm tròn. */
export const AMOUNT_TOLERANCE = 1;
/** Lượt đối soát không có nhịp quá lâu → coi như đã chết (Render restart). */
export const RUN_STALE_MS = 10 * 60 * 1000;
/** Mỗi lượt tự động lấy lại tiền về trong ngần này ngày gần nhất. */
export const AUTO_LOOKBACK_DAYS = 3;
