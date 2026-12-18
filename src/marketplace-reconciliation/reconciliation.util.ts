import { OrderStatus } from '../orders/schemas/order.schema';
import type { ShopeeEscrowDetailResponse, ShopeeWalletTransaction } from '../shopee-sync/open-api/shopee-open-api.types';
import { PLATFORM_VAT_RATE } from '../tax/tax.constants';
import { vnDate } from '../tax/tax-period.util';
import { AMOUNT_TOLERANCE, MatchStatus, WALLET_TYPE_CODES, WalletGroup } from './reconciliation.constants';

// ─── Số liệu Shopee ─────────────────────────────────────────────────────────

/** Số từ Shopee (có thể là chuỗi). Thiếu / không phải số → undefined. */
export function optNum(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}
const num = (v: unknown) => optNum(v) ?? 0;
/** Phí, thuế Shopee trừ của người bán — hiển thị là số dương dù Shopee ghi dấu nào. */
const deduction = (v: unknown) => Math.abs(num(v));

/** Các trường của MarketplaceSettlement lấy từ payment/get_escrow_detail. */
export function settlementFieldsFromEscrow(detail: ShopeeEscrowDetailResponse) {
  const inc = detail.order_income ?? {};
  const adjustments = inc.order_adjustment ?? [];
  const sellingPrice = optNum(inc.order_selling_price) ?? num(inc.original_price) - num(inc.seller_discount);
  return {
    hasDetail: true,
    escrowAmount: optNum(inc.escrow_amount),
    escrowAfterAdjustment: optNum(inc.escrow_amount_after_adjustment),
    adjustmentTotal: optNum(inc.total_adjustment_amount) ?? adjustments.reduce((s, a) => s + num(a.amount), 0),
    buyerTotal: num(inc.buyer_total_amount),
    productAmount: Math.max(0, sellingPrice),
    commissionFee: deduction(inc.commission_fee),
    serviceFee: deduction(inc.service_fee),
    transactionFee: deduction(inc.seller_transaction_fee),
    affiliateFee: deduction(inc.order_ams_commission_fee),
    buyerPaidShipping: num(inc.buyer_paid_shipping_fee),
    actualShipping: num(inc.actual_shipping_fee),
    shopeeShippingRebate: num(inc.shopee_shipping_rebate),
    reverseShipping: num(inc.reverse_shipping_fee),
    sellerReturnRefund: num(inc.seller_return_refund),
    withholdingVat: deduction(inc.withholding_vat_tax),
    withholdingPit: deduction(inc.withholding_pit_tax),
    returnOrderSns: detail.return_order_sn_list ?? [],
    raw: inc as Record<string, unknown>,
  };
}

// ─── So khớp ────────────────────────────────────────────────────────────────

export interface SettlementForMatch {
  payoutAmount: number;
  escrowAmount?: number | null;
  returnOrderSns?: string[];
}

export interface OrderForMatch {
  status: OrderStatus;
  paidAmount?: number;
  isDeleted?: boolean;
}

export interface MatchResult {
  status: MatchStatus;
  /** Sàn đã hoàn toàn bộ tiền cho khách. */
  fullRefund: boolean;
  expectedStatus: OrderStatus;
  /** "Đã thanh toán" mà đơn phải có — đúng số đồng bộ đơn Shopee ghi vào. */
  expectedPaid: number;
  systemPaid: number | null;
  /** systemPaid − expectedPaid (0 khi chưa có đơn). */
  difference: number;
}

/**
 * Giống quy tắc của đồng bộ đơn (shopee-open-api-order.mapper): escrow âm, hoặc bằng 0 mà có đơn trả
 * hàng, là hoàn toàn bộ → đơn Huỷ, đã thanh toán 0. Ngược lại đơn Đã giao, đã thanh toán = escrow.
 */
export function classifySettlement(s: SettlementForMatch, order: OrderForMatch | null | undefined): MatchResult {
  const escrow = s.escrowAmount ?? s.payoutAmount;
  const fullRefund = escrow < 0 || (escrow === 0 && (s.returnOrderSns?.length ?? 0) > 0);
  const expectedStatus = fullRefund ? OrderStatus.CANCELLED : OrderStatus.DELIVERED;
  const expectedPaid = fullRefund ? 0 : Math.max(0, Math.round(escrow));
  const base = { fullRefund, expectedStatus, expectedPaid };

  if (!order) return { ...base, status: MatchStatus.MISSING_ORDER, systemPaid: null, difference: 0 };
  const systemPaid = Math.round(order.paidAmount ?? 0);
  const difference = systemPaid - expectedPaid;
  if (order.isDeleted) return { ...base, status: MatchStatus.ORDER_DELETED, systemPaid, difference };
  if (order.status !== expectedStatus) return { ...base, status: MatchStatus.STATUS_MISMATCH, systemPaid, difference };
  if (Math.abs(difference) >= AMOUNT_TOLERANCE) return { ...base, status: MatchStatus.AMOUNT_MISMATCH, systemPaid, difference };
  return { ...base, status: MatchStatus.MATCHED, systemPaid, difference: 0 };
}

/** Ghi nhận "đã kiểm tra" chỉ còn giá trị khi chênh lệch y như lúc kiểm tra. */
export function ackStillValid(
  ack: { status: MatchStatus; systemPaid: number | null } | undefined | null,
  match: Pick<MatchResult, 'status' | 'systemPaid'>,
): boolean {
  return !!ack && match.status !== MatchStatus.MATCHED && ack.status === match.status && (ack.systemPaid ?? null) === match.systemPaid;
}

// ─── Tổng hợp ───────────────────────────────────────────────────────────────

export interface SummaryInput {
  payoutAmount: number;
  escrowAmount?: number | null;
  hasDetail?: boolean;
  buyerTotal?: number;
  productAmount?: number;
  commissionFee?: number;
  serviceFee?: number;
  transactionFee?: number;
  affiliateFee?: number;
  withholdingVat?: number;
  withholdingPit?: number;
  adjustmentTotal?: number;
  match: MatchStatus;
  acknowledged: boolean;
}

export function summarize(rows: SummaryInput[]) {
  const sum = (pick: (r: SummaryInput) => number | undefined | null) => rows.reduce((s, r) => s + (pick(r) ?? 0), 0);
  const byStatus = Object.fromEntries(Object.values(MatchStatus).map((st) => [st, 0])) as Record<MatchStatus, number>;
  for (const r of rows) byStatus[r.match] += 1;
  const fees = {
    commission: sum((r) => r.commissionFee),
    service: sum((r) => r.serviceFee),
    transaction: sum((r) => r.transactionFee),
    affiliate: sum((r) => r.affiliateFee),
    total: 0,
  };
  fees.total = fees.commission + fees.service + fees.transaction + fees.affiliate;
  const withholding = { vat: sum((r) => r.withholdingVat), pit: sum((r) => r.withholdingPit), total: 0, base: 0 };
  withholding.total = withholding.vat + withholding.pit;
  // Thuế GTGT sàn khấu trừ = 1% doanh thu → suy ra doanh thu sàn dùng để khấu trừ.
  withholding.base = Math.round(withholding.vat / PLATFORM_VAT_RATE);
  return {
    count: rows.length,
    payout: sum((r) => r.payoutAmount),
    escrow: sum((r) => r.escrowAmount),
    buyerTotal: sum((r) => r.buyerTotal),
    productAmount: sum((r) => r.productAmount),
    adjustments: sum((r) => r.adjustmentTotal),
    fees,
    withholding,
    missingDetail: rows.filter((r) => !r.hasDetail).length,
    byStatus,
    needsAction: rows.filter((r) => r.match !== MatchStatus.MATCHED && !r.acknowledged).length,
  };
}

// ─── Ví Shopee ──────────────────────────────────────────────────────────────

export function walletTypeName(t: ShopeeWalletTransaction['transaction_type']): string {
  const code = optNum(t);
  if (code !== undefined) return WALLET_TYPE_CODES[code] ?? `TYPE_${code}`;
  return String(t ?? '').trim().toUpperCase() || 'UNKNOWN';
}

export function walletGroupOf(type: string): WalletGroup {
  if (type.includes('ESCROW')) return WalletGroup.ORDER;
  if (type.includes('WITHDRAWAL')) return WalletGroup.WITHDRAWAL;
  if (type.includes('ADS') || type.includes('AFFILIATE')) return WalletGroup.ADS;
  if (type.includes('ADJUSTMENT')) return WalletGroup.ADJUSTMENT;
  return WalletGroup.OTHER;
}

/** Có `money_flow` thì theo đó; không thì giữ dấu Shopee ghi. */
export function signedWalletAmount(tx: ShopeeWalletTransaction): number {
  const amount = num(tx.amount);
  const flow = (tx.money_flow ?? '').toUpperCase();
  if (flow === 'MONEY_OUT') return -Math.abs(amount);
  if (flow === 'MONEY_IN') return Math.abs(amount);
  return amount;
}

export function walletFieldsFromShopee(tx: ShopeeWalletTransaction) {
  const type = walletTypeName(tx.transaction_type);
  const occurredAt = new Date(num(tx.create_time) * 1000);
  const amount = signedWalletAmount(tx);
  // transaction_id thiếu (chưa gặp) → khoá ổn định từ nội dung, để lấy lại không bị nhân đôi.
  const transactionId =
    tx.transaction_id !== undefined && tx.transaction_id !== null && String(tx.transaction_id) !== ''
      ? String(tx.transaction_id)
      : `${num(tx.create_time)}:${type}:${amount}:${tx.order_sn ?? ''}`;
  return {
    transactionId,
    occurredAt,
    type,
    group: walletGroupOf(type),
    amount,
    balanceAfter: optNum(tx.current_balance),
    status: tx.status ? String(tx.status).toUpperCase() : undefined,
    orderSn: tx.order_sn || undefined,
    description: tx.description || tx.reason || undefined,
    raw: tx as Record<string, unknown>,
  };
}

export function summarizeWallet(
  txs: { group: WalletGroup; amount: number; status?: string }[],
  monthPayout: number,
) {
  const counted = txs.filter((t) => t.status !== 'FAILED');
  const groups = Object.values(WalletGroup).map((group) => {
    const own = counted.filter((t) => t.group === group);
    return { group, count: own.length, amount: own.reduce((s, t) => s + t.amount, 0) };
  });
  const orderIn = groups.find((g) => g.group === WalletGroup.ORDER)!.amount;
  return {
    count: counted.length,
    moneyIn: counted.filter((t) => t.amount > 0).reduce((s, t) => s + t.amount, 0),
    moneyOut: counted.filter((t) => t.amount < 0).reduce((s, t) => s + t.amount, 0),
    groups,
    /** Tiền đơn vào ví so với tổng Shopee báo đã thanh toán cho các đơn trong tháng. */
    orderCheck: { wallet: orderIn, settlements: monthPayout, difference: orderIn - monthPayout },
  };
}

// ─── Thời gian ──────────────────────────────────────────────────────────────

/** [00:00 ngày 1, 00:00 ngày 1 tháng sau) theo giờ Việt Nam. */
export function monthRange(year: number, month: number): { from: Date; to: Date } {
  return { from: vnDate(year, month, 1), to: vnDate(year, month + 1, 1) };
}

/** Chia [fromS, toS] (giây) thành các cửa sổ ≤ maxS — giới hạn khoảng thời gian của API danh sách. */
export function timeWindows(fromS: number, toS: number, maxS: number): [number, number][] {
  const out: [number, number][] = [];
  for (let start = fromS; start < toS; start += maxS) out.push([start, Math.min(start + maxS, toS)]);
  return out;
}
