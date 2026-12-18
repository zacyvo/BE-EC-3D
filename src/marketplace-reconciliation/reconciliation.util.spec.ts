import { OrderStatus } from '../orders/schemas/order.schema';
import { MatchStatus, WalletGroup } from './reconciliation.constants';
import {
  ackStillValid,
  classifySettlement,
  monthRange,
  settlementFieldsFromEscrow,
  summarize,
  summarizeWallet,
  timeWindows,
  walletFieldsFromShopee,
  walletGroupOf,
  walletTypeName,
} from './reconciliation.util';

describe('classifySettlement', () => {
  const delivered = (paidAmount: number) => ({ status: OrderStatus.DELIVERED, paidAmount });

  it('khớp khi đơn Đã giao và đã thanh toán đúng số escrow', () => {
    expect(classifySettlement({ payoutAmount: 104_217, escrowAmount: 104_217 }, delivered(104_217))).toMatchObject({
      status: MatchStatus.MATCHED,
      expectedPaid: 104_217,
      difference: 0,
    });
  });

  it('lệch số tiền, lệch trạng thái, thiếu đơn, đơn đã xoá', () => {
    expect(classifySettlement({ payoutAmount: 100, escrowAmount: 100 }, delivered(130))).toMatchObject({
      status: MatchStatus.AMOUNT_MISMATCH,
      difference: 30,
    });
    expect(classifySettlement({ payoutAmount: 100, escrowAmount: 100 }, { status: OrderStatus.SHIPPED, paidAmount: 0 }).status).toBe(
      MatchStatus.STATUS_MISMATCH,
    );
    expect(classifySettlement({ payoutAmount: 100 }, null)).toMatchObject({ status: MatchStatus.MISSING_ORDER, systemPaid: null });
    expect(classifySettlement({ payoutAmount: 100 }, { ...delivered(100), isDeleted: true }).status).toBe(MatchStatus.ORDER_DELETED);
  });

  it('hoàn toàn bộ (escrow âm, hoặc 0 kèm đơn trả hàng) phải là đơn Huỷ, đã thanh toán 0 — như đồng bộ đơn', () => {
    const refunded = { payoutAmount: -28_700, escrowAmount: -28_700 };
    expect(classifySettlement(refunded, { status: OrderStatus.CANCELLED, paidAmount: 0 })).toMatchObject({
      status: MatchStatus.MATCHED,
      fullRefund: true,
      expectedPaid: 0,
    });
    expect(classifySettlement(refunded, delivered(0)).status).toBe(MatchStatus.STATUS_MISMATCH);
    expect(classifySettlement({ payoutAmount: 0, escrowAmount: 0, returnOrderSns: ['R1'] }, delivered(0)).expectedStatus).toBe(
      OrderStatus.CANCELLED,
    );
    // Trả một phần: escrow còn dương → vẫn Đã giao.
    expect(classifySettlement({ payoutAmount: 50, escrowAmount: 50, returnOrderSns: ['R1'] }, delivered(50)).status).toBe(MatchStatus.MATCHED);
  });

  it('chưa có chi tiết thì so theo số tổng của danh sách tiền về', () => {
    expect(classifySettlement({ payoutAmount: 90_000, escrowAmount: null }, delivered(90_000)).status).toBe(MatchStatus.MATCHED);
  });

  it('ghi nhận "đã kiểm tra" mất hiệu lực khi chênh lệch đổi', () => {
    const m = classifySettlement({ payoutAmount: 100, escrowAmount: 100 }, delivered(130));
    expect(ackStillValid({ status: MatchStatus.AMOUNT_MISMATCH, systemPaid: 130 }, m)).toBe(true);
    expect(ackStillValid({ status: MatchStatus.AMOUNT_MISMATCH, systemPaid: 120 }, m)).toBe(false);
    expect(ackStillValid({ status: MatchStatus.STATUS_MISMATCH, systemPaid: 130 }, m)).toBe(false);
    expect(ackStillValid(undefined, m)).toBe(false);
  });
});

describe('settlementFieldsFromEscrow', () => {
  it('đọc phí, thuế khấu trừ VN, điều chỉnh; phí luôn dương; thiếu trường thì 0', () => {
    const f = settlementFieldsFromEscrow({
      return_order_sn_list: ['R1'],
      order_income: {
        escrow_amount: 104_217,
        buyer_total_amount: 162_000,
        original_price: 160_000,
        seller_discount: 15_000,
        commission_fee: 5_800,
        service_fee: -7_250,
        seller_transaction_fee: 3_240,
        withholding_vat_tax: 1_450,
        withholding_pit_tax: '508' as unknown as number,
        order_adjustment: [{ amount: -2_000 }, { amount: 500 }],
      },
    });
    expect(f).toMatchObject({
      hasDetail: true,
      escrowAmount: 104_217,
      buyerTotal: 162_000,
      productAmount: 145_000,
      commissionFee: 5_800,
      serviceFee: 7_250,
      transactionFee: 3_240,
      affiliateFee: 0,
      withholdingVat: 1_450,
      withholdingPit: 508,
      adjustmentTotal: -1_500,
      returnOrderSns: ['R1'],
    });
    expect(f.escrowAfterAdjustment).toBeUndefined();
    expect(settlementFieldsFromEscrow({}).escrowAmount).toBeUndefined();
  });
});

describe('summarize', () => {
  it('cộng tiền, phí, thuế; suy doanh thu khấu trừ từ thuế GTGT 1%; đếm đơn cần xử lý', () => {
    const s = summarize([
      { payoutAmount: 100_000, escrowAmount: 100_000, hasDetail: true, commissionFee: 5_000, serviceFee: 2_000, withholdingVat: 1_200, withholdingPit: 420, match: MatchStatus.MATCHED, acknowledged: false },
      { payoutAmount: 50_000, hasDetail: false, match: MatchStatus.AMOUNT_MISMATCH, acknowledged: true },
      { payoutAmount: 20_000, hasDetail: true, withholdingVat: 300, match: MatchStatus.MISSING_ORDER, acknowledged: false },
    ]);
    expect(s).toMatchObject({ count: 3, payout: 170_000, missingDetail: 1, needsAction: 1 });
    expect(s.fees).toEqual({ commission: 5_000, service: 2_000, transaction: 0, affiliate: 0, total: 7_000 });
    expect(s.withholding).toEqual({ vat: 1_500, pit: 420, total: 1_920, base: 150_000 });
    expect(s.byStatus).toMatchObject({ MATCHED: 1, AMOUNT_MISMATCH: 1, MISSING_ORDER: 1, STATUS_MISMATCH: 0 });
  });
});

describe('ví Shopee', () => {
  it('nhận cả tên lẫn mã số loại giao dịch, phân nhóm', () => {
    expect(walletTypeName(101)).toBe('ESCROW_VERIFIED_ADD');
    expect(walletTypeName('202')).toBe('WITHDRAWAL_COMPLETED');
    expect(walletTypeName(999)).toBe('TYPE_999');
    expect(walletTypeName(' paid_ads_charge ')).toBe('PAID_ADS_CHARGE');
    expect(walletGroupOf('FAST_ESCROW_DISBURSE')).toBe(WalletGroup.ORDER);
    expect(walletGroupOf('AFFILIATE_FEE_DEDUCT')).toBe(WalletGroup.ADS);
    expect(walletGroupOf('ADJUSTMENT_CENTER_DEDUCT')).toBe(WalletGroup.ADJUSTMENT);
    expect(walletGroupOf('PERCEPTION_VAT_TAX_DEDUCT')).toBe(WalletGroup.OTHER);
  });

  it('dấu theo money_flow; thiếu transaction_id thì khoá ổn định', () => {
    const out = walletFieldsFromShopee({ amount: 300_000, money_flow: 'MONEY_OUT', transaction_type: 'WITHDRAWAL_CREATED', create_time: 1_766_000_000 });
    expect(out).toMatchObject({ amount: -300_000, group: WalletGroup.WITHDRAWAL, occurredAt: new Date(1_766_000_000_000) });
    expect(out.transactionId).toBe(walletFieldsFromShopee({ amount: 300_000, money_flow: 'MONEY_OUT', transaction_type: 'WITHDRAWAL_CREATED', create_time: 1_766_000_000 }).transactionId);
    expect(walletFieldsFromShopee({ transaction_id: 77, amount: -5 }).transactionId).toBe('77');
  });

  it('bỏ giao dịch FAILED, so tiền đơn vào ví với tổng Shopee báo đã thanh toán', () => {
    const w = summarizeWallet(
      [
        { group: WalletGroup.ORDER, amount: 100_000, status: 'COMPLETED' },
        { group: WalletGroup.ORDER, amount: 49_000 },
        { group: WalletGroup.WITHDRAWAL, amount: -120_000, status: 'COMPLETED' },
        { group: WalletGroup.WITHDRAWAL, amount: -99_000, status: 'FAILED' },
      ],
      150_000,
    );
    expect(w).toMatchObject({ count: 3, moneyIn: 149_000, moneyOut: -120_000 });
    expect(w.orderCheck).toEqual({ wallet: 149_000, settlements: 150_000, difference: -1_000 });
  });
});

describe('thời gian', () => {
  it('tháng theo giờ Việt Nam, tháng 12 sang năm sau', () => {
    expect(monthRange(2026, 12)).toEqual({ from: new Date('2026-11-30T17:00:00Z'), to: new Date('2026-12-31T17:00:00Z') });
  });

  it('chia cửa sổ không vượt giới hạn, phủ kín khoảng', () => {
    expect(timeWindows(0, 25, 10)).toEqual([[0, 10], [10, 20], [20, 25]]);
    expect(timeWindows(5, 5, 10)).toEqual([]);
  });
});
