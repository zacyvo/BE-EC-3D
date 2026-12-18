import { ConflictException } from '@nestjs/common';
import mongoose, { Connection, Model, Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import * as XLSX from 'xlsx';
import { Order, OrderDocument, OrderSchema } from '../orders/schemas/order.schema';
import { ShopeeOpenApiCallError } from '../shopee-sync/open-api/shopee-open-api.service';
import { ShopeeOrderSyncIssue, ShopeeOrderSyncIssueDocument, ShopeeOrderSyncIssueSchema } from '../shopee-sync/schemas/shopee-order-sync-issue.schema';
import { Staff, StaffDocument, StaffSchema } from '../staff/schemas/staff.schema';
import { MarketplaceReconciliationService } from './marketplace-reconciliation.service';
import { buildReconciliationWorkbook } from './reconciliation-excel.util';
import { MatchStatus } from './reconciliation.constants';
import { monthRange } from './reconciliation.util';
import {
  MarketplaceReconciliationRun,
  MarketplaceReconciliationRunDocument,
  MarketplaceReconciliationRunSchema,
} from './schemas/marketplace-reconciliation-run.schema';
import { MarketplaceSettlement, MarketplaceSettlementDocument, MarketplaceSettlementSchema } from './schemas/marketplace-settlement.schema';
import {
  MarketplaceWalletTransaction,
  MarketplaceWalletTransactionDocument,
  MarketplaceWalletTransactionSchema,
} from './schemas/marketplace-wallet-transaction.schema';
import { ShopeeSettlementSyncService } from './shopee-settlement-sync.service';

/**
 * Đối soát sàn trên MongoDB in-memory: lấy tiền về từ Shopee (API giả lập ở tầng ShopeeOpenApiService)
 * → so với đơn trong hệ thống → ghi nhận đã kiểm tra → đơn chưa nhận tiền → Excel.
 */
jest.setTimeout(60_000);

const staffId = new Types.ObjectId().toString();
const DEC = monthRange(2026, 12);
const s = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);

let mongod: MongoMemoryServer;
let conn: Connection;
let settlements: Model<MarketplaceSettlementDocument>;
let wallet: Model<MarketplaceWalletTransactionDocument>;
let runs: Model<MarketplaceReconciliationRunDocument>;
let orders: Model<OrderDocument>;
let issues: Model<ShopeeOrderSyncIssueDocument>;
let staff: Model<StaffDocument>;

/** Shopee giả: danh sách tiền về + chi tiết từng đơn + ví. */
let escrowList: { order_sn: string; payout_amount: number; escrow_release_time: number }[];
let details: Record<string, Record<string, unknown> | Error>;
let walletTxs: Record<string, unknown>[] | Error;
const api = {
  getEscrowList: jest.fn(async ({ releaseTimeFrom, releaseTimeTo, pageNo }: { releaseTimeFrom: number; releaseTimeTo: number; pageNo: number }) => {
    const inWindow = escrowList.filter((e) => e.escrow_release_time >= releaseTimeFrom && e.escrow_release_time <= releaseTimeTo);
    const page = inWindow.slice((pageNo - 1) * 2, pageNo * 2); // 2 dòng/trang để thử phân trang
    return { escrow_list: page, more: pageNo * 2 < inWindow.length };
  }),
  getEscrowDetail: jest.fn(async (orderSn: string) => {
    const d = details[orderSn];
    if (d instanceof Error) throw d;
    return { order_sn: orderSn, order_income: d ?? {} };
  }),
  getWalletTransactionList: jest.fn(async () => {
    if (walletTxs instanceof Error) throw walletTxs;
    return { transaction_list: walletTxs, more: false };
  }),
};
const auth = {
  requireConnected: jest.fn(async () => ({})),
  statusView: jest.fn(async () => ({ configured: true, connected: true, status: 'ACTIVE', shopName: 'Luxe Glow' })),
};
const orderSync = { startSyncByOrderSns: jest.fn(async () => ({ _id: new Types.ObjectId() })) };
const audit = { log: jest.fn().mockResolvedValue(undefined) };
let sync: ShopeeSettlementSyncService;
let service: MarketplaceReconciliationService;

async function order(code: string, extra: Record<string, unknown> = {}) {
  const _id = new Types.ObjectId();
  await orders.collection.insertOne({
    _id,
    status: 'DELIVERED',
    subtotal: 0,
    total: 0,
    paidAmount: 0,
    isDeleted: false,
    externalRef: { channel: 'SHOPEE', code },
    createdAt: new Date('2026-12-01T05:00:00Z'),
    ...extra,
  } as never);
  return String(_id);
}

async function runOnce(range = { from: DEC.from, to: new Date('2026-12-20T00:00:00Z') }, force = false) {
  const run = await sync.acquireRun({ ...range, automatic: false, force, startedBy: staffId });
  await sync.execute(run!);
  return runs.findById(run!._id).lean();
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: '5.0.19' } });
  conn = await mongoose.createConnection(mongod.getUri()).asPromise();
  const model = <T>(name: string, schema: mongoose.Schema) => conn.model(name, schema) as unknown as Model<T>;
  settlements = model<MarketplaceSettlementDocument>(MarketplaceSettlement.name, MarketplaceSettlementSchema);
  wallet = model<MarketplaceWalletTransactionDocument>(MarketplaceWalletTransaction.name, MarketplaceWalletTransactionSchema);
  runs = model<MarketplaceReconciliationRunDocument>(MarketplaceReconciliationRun.name, MarketplaceReconciliationRunSchema);
  orders = model<OrderDocument>(Order.name, OrderSchema);
  issues = model<ShopeeOrderSyncIssueDocument>(ShopeeOrderSyncIssue.name, ShopeeOrderSyncIssueSchema);
  staff = model<StaffDocument>(Staff.name, StaffSchema);
  await Promise.all([settlements.init(), wallet.init(), runs.init()]);
  const syncConfig = { get: () => ({ enabled: true }) };
  const apiConfig = { configErrors: () => [] };
  const config = { get: (_k: string, d?: unknown) => d };
  sync = new ShopeeSettlementSyncService(settlements, wallet, runs, syncConfig as never, apiConfig as never, auth as never, api as never, config as never);
  service = new MarketplaceReconciliationService(
    settlements, wallet, runs, orders, issues, staff, sync, auth as never, orderSync as never, audit as never,
  );
});

afterAll(async () => {
  await conn?.close();
  await mongod?.stop();
});

beforeEach(async () => {
  await Promise.all(Object.values(conn.collections).map((c) => c.deleteMany({})));
  jest.clearAllMocks();
  escrowList = [];
  details = {};
  walletTxs = [];
});

describe('lấy dữ liệu từ Shopee', () => {
  it('phân trang tiền về, lấy chi tiết từng đơn, ghi giao dịch ví; lượt sau chỉ lấy chi tiết đơn mới hoặc đổi số', async () => {
    escrowList = [
      { order_sn: 'A', payout_amount: 104_217, escrow_release_time: s('2026-12-05T03:00:00Z') },
      { order_sn: 'B', payout_amount: 50_000, escrow_release_time: s('2026-12-06T03:00:00Z') },
      { order_sn: 'C', payout_amount: 20_000, escrow_release_time: s('2026-12-10T03:00:00Z') },
    ];
    details = {
      A: { escrow_amount: 104_217, commission_fee: 5_800, withholding_vat_tax: 1_450, withholding_pit_tax: 508 },
      B: { escrow_amount: 50_000 },
      C: { escrow_amount: 20_000 },
    };
    walletTxs = [
      { transaction_id: 1, transaction_type: 'ESCROW_VERIFIED_ADD', amount: 104_217, create_time: s('2026-12-05T03:00:00Z'), order_sn: 'A', status: 'COMPLETED' },
      { transaction_id: 2, transaction_type: 'WITHDRAWAL_CREATED', amount: -100_000, create_time: s('2026-12-07T03:00:00Z'), status: 'COMPLETED' },
    ];

    const first = await runOnce();
    expect(first).toMatchObject({ status: 'COMPLETED', settlementCount: 3, newCount: 3, detailFetched: 3, walletCount: 4, failures: [] });
    // 1/12 → 20/12 = 2 cửa sổ 14 ngày; cửa sổ đầu 2 trang.
    expect(api.getEscrowList).toHaveBeenCalledTimes(3);
    expect(await settlements.findOne({ orderSn: 'A' }).lean()).toMatchObject({
      hasDetail: true,
      payoutAmount: 104_217,
      commissionFee: 5_800,
      withholdingVat: 1_450,
      withholdingPit: 508,
      releasedAt: new Date('2026-12-05T03:00:00Z'),
    });
    // Cùng giao dịch ví ở 2 cửa sổ → ghi 1 lần theo transaction_id.
    expect(await wallet.countDocuments()).toBe(2);

    api.getEscrowDetail.mockClear();
    escrowList[1].payout_amount = 48_000; // Shopee điều chỉnh đơn B
    const second = await runOnce();
    expect(second).toMatchObject({ newCount: 0, detailFetched: 1 });
    expect(api.getEscrowDetail).toHaveBeenCalledWith('B');

    api.getEscrowDetail.mockClear();
    expect(await runOnce(undefined, true)).toMatchObject({ detailFetched: 3 });
  });

  it('chi tiết một đơn lỗi thì ghi lại và lượt sau thử lại; lỗi uỷ quyền làm hỏng cả lượt; ví lỗi không làm hỏng lượt', async () => {
    escrowList = [{ order_sn: 'A', payout_amount: 1_000, escrow_release_time: s('2026-12-05T03:00:00Z') }];
    details = { A: new ShopeeOpenApiCallError('PERMANENT', 'error_not_found', 'get_escrow_detail: error_not_found') };
    walletTxs = new ShopeeOpenApiCallError('PERMANENT', 'error_permission', 'không có quyền');

    const run = await runOnce();
    expect(run).toMatchObject({ status: 'COMPLETED', failures: [{ orderSn: 'A' }], walletError: 'không có quyền' });
    expect(await settlements.findOne({ orderSn: 'A' }).lean()).toMatchObject({ hasDetail: false, detailError: expect.stringContaining('error_not_found') });

    details = { A: { escrow_amount: 1_000 } };
    walletTxs = [];
    expect(await runOnce()).toMatchObject({ detailFetched: 1, failures: [] });
    expect(await settlements.findOne({ orderSn: 'A' }).lean()).toMatchObject({ hasDetail: true, detailError: null });

    api.getEscrowList.mockRejectedValueOnce(new ShopeeOpenApiCallError('REAUTH', 'invalid_access_token', 'cần kết nối lại'));
    expect(await runOnce()).toMatchObject({ status: 'FAILED', errorMessage: 'cần kết nối lại' });
  });

  it('một lượt chạy mỗi lúc; lượt mất nhịp quá 10 phút bị đánh FAILED để chạy tiếp được', async () => {
    const running = await sync.acquireRun({ from: DEC.from, to: DEC.to, automatic: false, force: false });
    expect(running).not.toBeNull();
    expect(await sync.acquireRun({ from: DEC.from, to: DEC.to, automatic: true, force: false })).toBeNull();
    await expect(sync.start(staffId, DEC, false)).rejects.toBeInstanceOf(ConflictException);

    await runs.collection.updateOne({ _id: running!._id }, { $set: { updatedAt: new Date(Date.now() - 11 * 60_000) } });
    expect(await sync.acquireRun({ from: DEC.from, to: DEC.to, automatic: true, force: false })).not.toBeNull();
    expect(await runs.findById(running!._id).lean()).toMatchObject({ status: 'FAILED', errorMessage: expect.stringContaining('gián đoạn') });
  });
});

describe('so khớp với đơn trong hệ thống', () => {
  beforeEach(async () => {
    escrowList = [
      { order_sn: 'OK', payout_amount: 100_000, escrow_release_time: s('2026-12-05T03:00:00Z') },
      { order_sn: 'LECH', payout_amount: 80_000, escrow_release_time: s('2026-12-05T04:00:00Z') },
      { order_sn: 'DANGGIAO', payout_amount: 60_000, escrow_release_time: s('2026-12-05T05:00:00Z') },
      { order_sn: 'THIEU', payout_amount: 40_000, escrow_release_time: s('2026-12-06T03:00:00Z') },
      { order_sn: 'CHOGHEP', payout_amount: 30_000, escrow_release_time: s('2026-12-06T04:00:00Z') },
      { order_sn: 'HOAN', payout_amount: -28_700, escrow_release_time: s('2026-12-07T03:00:00Z') },
      { order_sn: 'XOA', payout_amount: 10_000, escrow_release_time: s('2026-12-07T04:00:00Z') },
      { order_sn: 'THANG11', payout_amount: 5_000, escrow_release_time: s('2026-11-29T03:00:00Z') },
    ];
    details = Object.fromEntries(escrowList.map((e) => [e.order_sn, { escrow_amount: e.payout_amount, withholding_vat_tax: 100 }]));
    walletTxs = [{ transaction_id: 1, transaction_type: 101, amount: 100_000, create_time: s('2026-12-05T03:00:00Z') }];
    await order('OK', { paidAmount: 100_000 });
    await order('LECH', { paidAmount: 95_000 });
    await order('DANGGIAO', { status: 'SHIPPED' });
    await order('HOAN', { status: 'CANCELLED' });
    await order('XOA', { paidAmount: 10_000, isDeleted: true });
    await issues.collection.insertOne({ orderCode: 'CHOGHEP', status: 'OPEN' } as never);
    await runOnce({ from: new Date('2026-11-25T00:00:00Z'), to: new Date('2026-12-20T00:00:00Z') });
  });

  it('phân loại từng đơn trong tháng theo ngày tiền về, kèm tổng hợp và kiểm tra ví', async () => {
    const v = await service.month(2026, 12);
    const by = Object.fromEntries(v.rows.map((r) => [r.orderSn, r]));
    expect(Object.keys(by)).not.toContain('THANG11');
    expect(by.OK).toMatchObject({ match: MatchStatus.MATCHED, orderId: expect.any(String) });
    expect(by.LECH).toMatchObject({ match: MatchStatus.AMOUNT_MISMATCH, difference: 15_000, hint: expect.stringContaining('95.000đ') });
    expect(by.DANGGIAO).toMatchObject({ match: MatchStatus.STATUS_MISMATCH, systemStatus: 'SHIPPED', hint: expect.stringContaining('Đang giao') });
    expect(by.THIEU).toMatchObject({ match: MatchStatus.MISSING_ORDER, orderId: null, hint: 'Chưa đồng bộ đơn này về hệ thống' });
    expect(by.CHOGHEP.hint).toContain('chờ ghép sản phẩm');
    expect(by.HOAN).toMatchObject({ match: MatchStatus.MATCHED, fullRefund: true });
    expect(by.XOA.match).toBe(MatchStatus.ORDER_DELETED);

    expect(v.summary).toMatchObject({ count: 7, payout: 291_300, needsAction: 5 });
    expect(v.summary.withholding.vat).toBe(700);
    expect(v.wallet.orderCheck).toEqual({ wallet: 100_000, settlements: 291_300, difference: -191_300 });
    expect(v.coverage).toMatchObject({ from: new Date('2026-11-25T00:00:00Z'), to: new Date('2026-12-20T00:00:00Z') });
    expect(v.connection).toMatchObject({ connected: true });
  });

  it('ghi nhận đã kiểm tra; số đổi thì hiện lại; đơn đã khớp không ghi nhận được; bỏ ghi nhận', async () => {
    await staff.collection.insertOne({ _id: new Types.ObjectId(staffId), name: 'Chủ shop', isDeleted: false } as never);
    await service.acknowledge('LECH', 'Shopee trừ thêm phí, đã hỏi CSKH', staffId);
    let lech = (await service.month(2026, 12)).rows.find((r) => r.orderSn === 'LECH')!;
    expect(lech).toMatchObject({ acknowledged: true, ack: { note: 'Shopee trừ thêm phí, đã hỏi CSKH', byName: 'Chủ shop' } });
    expect((await service.month(2026, 12)).summary.needsAction).toBe(4);

    await orders.updateOne({ 'externalRef.code': 'LECH' }, { $set: { paidAmount: 90_000 } });
    lech = (await service.month(2026, 12)).rows.find((r) => r.orderSn === 'LECH')!;
    expect(lech.acknowledged).toBe(false);

    await expect(service.acknowledge('OK', 'abc', staffId)).rejects.toThrow('đã khớp');
    await expect(service.acknowledge('KHONGCO', 'abc', staffId)).rejects.toThrow('Không tìm thấy');
    await service.removeAck('LECH', staffId);
    expect((await settlements.findOne({ orderSn: 'LECH' }).lean())!.ack).toBeUndefined();
  });

  it('đồng bộ lại đơn đi qua luồng đồng bộ đơn Shopee', async () => {
    const res = await service.resyncOrders(['LECH', 'THIEU'], staffId);
    expect(orderSync.startSyncByOrderSns).toHaveBeenCalledWith(staffId, ['LECH', 'THIEU'], 'Đối soát');
    expect(res.batchId).toEqual(expect.any(String));
  });

  it('Excel có tổng hợp, từng đơn, ví', async () => {
    const view = await service.month(2026, 12);
    const wb = XLSX.read(buildReconciliationWorkbook(view));
    expect(wb.SheetNames).toEqual(['Tổng hợp', 'Từng đơn', 'Ví Shopee']);
    const rows = XLSX.utils.sheet_to_json<(string | number)[]>(wb.Sheets['Từng đơn'], { header: 1, defval: '' });
    expect(rows).toHaveLength(8);
    expect(rows.find((r) => r[0] === 'LECH')![11]).toBe('Lệch số tiền');
    // Đơn chưa có chi tiết: cột phí, thuế để trống (không ghi 0), số Shopee trả vẫn có.
    await settlements.updateOne({ orderSn: 'LECH' }, { $set: { hasDetail: false } });
    const noDetail = XLSX.utils.sheet_to_json<(string | number)[]>(
      XLSX.read(buildReconciliationWorkbook(await service.month(2026, 12))).Sheets['Từng đơn'],
      { header: 1, defval: '' },
    ).find((r) => r[0] === 'LECH')!;
    expect(noDetail.slice(2, 8)).toEqual(['', '', '', '', '', '']);
    expect(noDetail[8]).toBe(view.rows.find((r) => r.orderSn === 'LECH')!.payoutAmount);
  });
});

describe('đơn đã hoàn thành chưa thấy tiền về', () => {
  it('chỉ xét đơn đặt từ lần lấy dữ liệu đầu tiên; quá hạn khi dữ liệu đã phủ đủ lâu sau ngày đặt', async () => {
    escrowList = [{ order_sn: 'DA_VE', payout_amount: 1_000, escrow_release_time: s('2026-12-10T03:00:00Z') }];
    details = { DA_VE: { escrow_amount: 1_000 } };
    expect((await service.unsettled()).coverage).toBeNull();
    await runOnce({ from: new Date('2026-11-01T00:00:00Z'), to: new Date('2026-12-20T00:00:00Z') });

    await order('DA_VE', { paidAmount: 1_000 });
    await order('CU', { createdAt: new Date('2026-10-20T00:00:00Z') });
    await order('LAU', { createdAt: new Date('2026-11-20T00:00:00Z'), total: 200_000 });
    await order('MOI', { createdAt: new Date('2026-12-15T00:00:00Z') });
    await order('DANGGIAO', { createdAt: new Date('2026-11-20T00:00:00Z'), status: 'SHIPPED' });

    const u = await service.unsettled(new Date('2026-12-21T00:00:00Z'));
    expect(u.orders.map((o) => o.orderSn)).toEqual(['LAU', 'MOI']);
    expect(u.orders[0]).toMatchObject({ overdue: true, ageDays: 31, total: 200_000 });
    expect(u.orders[1]).toMatchObject({ overdue: false });
  });
});
