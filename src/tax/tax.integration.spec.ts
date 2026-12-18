import { BadRequestException, ConflictException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import mongoose, { Connection, Model, Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import * as XLSX from 'xlsx';
import { EInvoice, EInvoiceSchema } from '../einvoice/schemas/einvoice.schema';
import { ExternalRevenue, ExternalRevenueSchema } from '../external-revenue/schemas/external-revenue.schema';
import { MarketplaceSettlement, MarketplaceSettlementSchema } from '../marketplace-reconciliation/schemas/marketplace-settlement.schema';
import { Order, OrderDocument, OrderSchema } from '../orders/schemas/order.schema';
import { Staff, StaffDocument, StaffSchema } from '../staff/schemas/staff.schema';
import { UpdateTaxSettingDto } from './dto/tax.dto';
import { TaxAdjustment, TaxAdjustmentSchema } from './schemas/tax-adjustment.schema';
import { TaxDeclaration, TaxDeclarationDocument, TaxDeclarationSchema } from './schemas/tax-declaration.schema';
import { TaxReminder, TaxReminderDocument, TaxReminderSchema } from './schemas/tax-reminder.schema';
import { TaxSetting, TaxSettingDocument, TaxSettingSchema } from './schemas/tax-setting.schema';
import { TaxAutomationService } from './tax-automation.service';
import { buildDeclarationWorkbook } from './tax-excel.util';
import { TaxRevenueService } from './tax-revenue.service';
import { TaxService } from './tax.service';
import { DEFAULT_CHANNEL_RULES, FirstQuarterScope, TAX_CHANNELS, TaxChannel, TaxFilingMode } from './tax.constants';

/** Khai báo thuế trên MongoDB in-memory: gom doanh thu → kỳ khai → nộp → bổ sung → tự động. */
jest.setTimeout(60_000);

const M = 1_000_000;
const staffId = new Types.ObjectId().toString();
const at = (s: string) => new Date(`${s}T05:00:00Z`); // 12h trưa giờ VN
/** Sau khi hết năm 2026, trước hạn 01/02/2027. */
const JAN_2027 = new Date('2027-01-10T03:00:00Z');

let mongod: MongoMemoryServer;
let conn: Connection;
let orders: Model<OrderDocument>;
let externals: Model<ExternalRevenue>;
let invoices: Model<EInvoice>;
let declarations: Model<TaxDeclarationDocument>;
let reminders: Model<TaxReminderDocument>;
let settlements: Model<MarketplaceSettlement>;
let tax: TaxService;
let automation: TaxAutomationService;
const audit = { log: jest.fn().mockResolvedValue(undefined) };
const bank = {
  get: () => ({
    accounts: {
      PERSONAL: { accountNumber: '0123456789', accountName: 'NGUYEN VAN A', bankName: 'Vietcombank' },
      BUSINESS: { accountNumber: '', accountName: '', bankName: '' },
    },
  }),
};
const zaloConfig = { get: jest.fn(() => ({ enabled: true, adminUrl: 'https://admin.test' })) };
const zalo = { sendMessage: jest.fn() };
const recipients = { getApprovedRecipients: jest.fn().mockResolvedValue([{ chatId: 'owner', source: 'ENV' }]) };

/** Ghi thẳng vào collection: chỉ cần các field bảng kê doanh thu đọc. */
async function order(extra: Record<string, unknown>) {
  const _id = new Types.ObjectId();
  await orders.collection.insertOne({
    _id,
    status: 'DELIVERED',
    subtotal: 0,
    total: 0,
    isDeleted: false,
    createdAt: at('2026-08-01'),
    ...extra,
  } as never);
  return _id;
}

const settingsDto = (extra: Partial<UpdateTaxSettingDto> = {}): UpdateTaxSettingDto => ({
  taxpayer: { name: 'HKD Test', taxCode: '079197022908', representative: 'Người Đại Diện', address: 'HCM', phone: '', email: '' },
  businessStartDate: '2026-07-15',
  channelRules: TAX_CHANNELS.map((channel: TaxChannel) => ({ channel, ...DEFAULT_CHANNEL_RULES[channel] })),
  filingMode: TaxFilingMode.AUTO,
  firstQuarterScope: FirstQuarterScope.QUARTER_ONLY,
  bankAccounts: [],
  zaloReminderEnabled: false,
  ...extra,
});

const submitDto = (computedAt: Date) => ({
  computedAt: computedAt.toISOString(),
  submittedAt: '2027-01-10',
  transactionCode: ' 11020260001 ',
  channel: 'PORTAL' as const,
});

beforeAll(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: '5.0.19' } });
  conn = await mongoose.createConnection(mongod.getUri()).asPromise();
  const model = <T>(name: string, schema: mongoose.Schema) => conn.model(name, schema) as unknown as Model<T>;
  orders = model<OrderDocument>(Order.name, OrderSchema);
  externals = model<ExternalRevenue>(ExternalRevenue.name, ExternalRevenueSchema);
  invoices = model<EInvoice>(EInvoice.name, EInvoiceSchema);
  declarations = model<TaxDeclarationDocument>(TaxDeclaration.name, TaxDeclarationSchema);
  reminders = model<TaxReminderDocument>(TaxReminder.name, TaxReminderSchema);
  const adjustments = model<TaxAdjustment>(TaxAdjustment.name, TaxAdjustmentSchema);
  settlements = model<MarketplaceSettlement>(MarketplaceSettlement.name, MarketplaceSettlementSchema);
  await Promise.all([declarations.init(), reminders.init()]);
  const revenue = new TaxRevenueService(orders, externals as never, invoices as never, adjustments as never, settlements as never);
  tax = new TaxService(
    model<TaxSettingDocument>(TaxSetting.name, TaxSettingSchema),
    declarations,
    adjustments as never,
    model<StaffDocument>(Staff.name, StaffSchema),
    revenue,
    bank as never,
    audit as never,
  );
  automation = new TaxAutomationService(tax, reminders, zaloConfig as never, zalo as never, recipients as never);
});

afterAll(async () => {
  await conn?.close();
  await mongod?.stop();
});

beforeEach(async () => {
  await Promise.all(Object.values(conn.collections).map((c) => c.deleteMany({})));
  zalo.sendMessage.mockReset().mockResolvedValue({ ok: true });
  audit.log.mockClear();
});

async function makeH2() {
  await tax.updateSettings(settingsDto(), staffId);
  const { declaration } = await tax.createDeclaration('2026-H2', staffId);
  return String(declaration._id);
}

describe('gom doanh thu', () => {
  it('đúng nguồn, đúng ngày, đúng số tiền', async () => {
    await tax.updateSettings(settingsDto(), staffId);
    await order({ total: 530_000, subtotal: 500_000, deliveredAt: at('2026-08-05') }); // gồm ship
    await order({ total: 9 * M, status: 'CANCELLED' });
    await order({ total: 9 * M, status: 'SHIPPED' });
    await order({ total: 9 * M, isDeleted: true, deliveredAt: at('2026-08-05') });
    await order({ total: 8 * M, deliveredAt: at('2026-06-30'), createdAt: at('2026-06-20') }); // trước 15/7
    await order({ total: 100, subtotal: 145_000, externalRef: { channel: 'SHOPEE', code: 'SP1' }, createdAt: at('2026-09-01') });
    await externals.create({ source: 'CONTRACT', month: 12, year: 2026, revenue: 20 * M, cost: 0, platformFee: 0 });
    await externals.create({ source: 'CONTRACT', month: 1, year: 2027, revenue: 77 * M, cost: 0, platformFee: 0 });

    const o = await tax.overview(2026, JAN_2027);
    expect(Object.fromEntries(o.channels.map((c) => [c.channel, c.amount]))).toEqual({
      WEBSITE: 530_000,
      SHOPEE: 145_000,
      CONTRACT: 20 * M,
    });
    const codes = o.warnings.map((w) => w.code);
    expect(codes).toEqual(expect.arrayContaining(['REVENUE_BEFORE_START', 'ORDERS_SHIPPING', 'DATE_ESTIMATED', 'BANK_ACCOUNTS_NOT_NOTIFIED']));
    expect(codes).not.toContain('SETTINGS_UNCONFIRMED');
  });

  it('đơn giao 23h30 ngày 31/12 giờ VN thuộc năm 2026, 0h30 ngày 1/1 thuộc năm 2027', async () => {
    await tax.updateSettings(settingsDto(), staffId);
    await order({ total: 1 * M, deliveredAt: new Date('2026-12-31T16:30:00Z') });
    await order({ total: 2 * M, deliveredAt: new Date('2026-12-31T17:30:00Z') });
    expect((await tax.overview(2026)).threshold.revenue).toBe(1 * M);
    expect((await tax.overview(2027)).threshold.revenue).toBe(2 * M);
  });

  it('trả hàng ghi giảm vào kỳ hoàn trả, không sửa kỳ bán', async () => {
    await tax.updateSettings(settingsDto(), staffId);
    await order({
      total: 10 * M,
      deliveredAt: at('2026-12-28'),
      returnRequest: { status: 'COMPLETED', refundAmount: 4 * M, history: [{ status: 'COMPLETED', at: at('2027-01-05') }] },
    });
    await order({ total: 5 * M, deliveredAt: at('2026-12-28'), returnRequest: { status: 'REJECTED', refundAmount: 5 * M, history: [] } });
    expect((await tax.overview(2026)).threshold.revenue).toBe(15 * M);
    expect((await tax.overview(2027)).threshold.revenue).toBe(-4 * M);
  });

  it('cảnh báo tính hai lần và hoá đơn lớn hơn doanh thu', async () => {
    await tax.updateSettings(settingsDto(), staffId);
    await order({ subtotal: M, externalRef: { channel: 'SHOPEE', code: 'SP2' }, createdAt: at('2026-09-01') });
    await externals.create({ source: 'SHOPEE', month: 9, year: 2026, revenue: M, cost: 0, platformFee: 0 });
    await invoices.collection.insertOne({
      invoiceKind: 'TAX_AUTHORITY', localStatus: 'ISSUED', isDeleted: false, totalAmount: 50 * M, arisingDate: at('2026-10-01'),
    } as never);
    const codes = (await tax.overview(2026, JAN_2027)).warnings.map((w) => w.code);
    expect(codes).toEqual(expect.arrayContaining(['DOUBLE_COUNT', 'INVOICE_OVER_REVENUE']));
  });
});

describe('tờ khai ≤ 1 tỷ', () => {
  it('lập một lần dù gọi đồng thời', async () => {
    await tax.updateSettings(settingsDto(), staffId);
    const all = await Promise.all([1, 2, 3].map(() => tax.createDeclaration('2026-H2', staffId)));
    expect(new Set(all.map((x) => String(x.declaration._id))).size).toBe(1);
    expect(await declarations.countDocuments()).toBe(1);
  });

  it('kỳ không phải khai thì từ chối', async () => {
    await tax.updateSettings(settingsDto(), staffId);
    await expect(tax.createDeclaration('2026-Q4', staffId)).rejects.toThrow(BadRequestException);
    await expect(tax.createDeclaration('2026-YEAR', staffId)).rejects.toThrow(BadRequestException);
  });

  it('thuế sàn: ước tính → nhập theo chứng từ → đề nghị hoàn', async () => {
    await order({ subtotal: 10 * M, externalRef: { channel: 'SHOPEE', code: 'SP3' }, createdAt: at('2026-09-01') });
    const id = await makeH2();
    expect((await tax.getDeclaration(id)).totals).toMatchObject({ withheldVat: 100_000, withheldPit: 50_000 });
    await tax.updateDraft(id, { withheldOverride: { vat: 90_000, pit: 45_000 } }, staffId);
    const d = await tax.getDeclaration(id);
    expect(d.totals).toMatchObject({ overpaidVat: 90_000, overpaidPit: 45_000 });
    expect(d.withheldEstimate).toEqual({ vat: 100_000, pit: 50_000 });
    expect(d.canRefund).toBe(true);
    await expect(tax.updateDraft(id, { refund: { mode: 'REFUND' } }, staffId)).rejects.toThrow('Nhập đủ');
    await tax.updateDraft(id, { refund: { mode: 'REFUND', holder: 'A', number: '1234', bank: 'VCB' } }, staffId);
    await tax.updateDraft(id, { withheldOverride: null }, staffId);
    const reset = await tax.getDeclaration(id);
    expect(reset.totals.withheldVat).toBe(100_000);
    expect(reset.refund.mode).toBe('REFUND');
  });

  it('thuế sàn: đơn có dữ liệu đối soát lấy số Shopee thật, đơn khác ước tính; số về sau làm tờ khai lệch', async () => {
    const settle = (orderSn: string, vat: number, pit: number) =>
      settlements.create({ channel: 'SHOPEE', orderSn, releasedAt: at('2026-09-10'), payoutAmount: 1, hasDetail: true, withholdingVat: vat, withholdingPit: pit });
    await order({ subtotal: 10 * M, externalRef: { channel: 'SHOPEE', code: 'SP4' }, createdAt: at('2026-09-01') });
    await order({ subtotal: 2 * M, externalRef: { channel: 'SHOPEE', code: 'SP5' }, createdAt: at('2026-09-01') });
    await settle('SP4', 98_000, 34_300);
    // Chỉ có số tổng, chưa có chi tiết → vẫn ước tính.
    await settlements.create({ channel: 'SHOPEE', orderSn: 'SP5', releasedAt: at('2026-09-10'), payoutAmount: 1, hasDetail: false, withholdingVat: 1 });
    const id = await makeH2();
    let d = await tax.getDeclaration(id);
    expect(d.totals).toMatchObject({ withheldVat: 98_000 + 20_000, withheldPit: 34_300 + 10_000 });
    expect(d.withheldPlatform).toMatchObject({ actualOrders: 1, actualVat: 98_000, actualPit: 34_300, estimatedRows: 1 });
    expect(d.withheldEstimate).toEqual({ vat: 120_000, pit: 60_000 });
    expect(d.drift).toBeNull();

    await settlements.updateOne({ orderSn: 'SP5' }, { $set: { hasDetail: true, withholdingVat: 19_500, withholdingPit: 6_800 } });
    d = await tax.getDeclaration(id);
    expect(d.drift).toEqual({ revenue: 0, payable: 0, withheld: 19_500 + 6_800 - 30_000 });
    await tax.recalculate(id, staffId);
    d = await tax.getDeclaration(id);
    expect(d.totals).toMatchObject({ withheldVat: 117_500, withheldPit: 41_100 });
    expect(d.withheldPlatform).toMatchObject({ actualOrders: 2, estimatedRows: 0 });
    expect(d.drift).toBeNull();
  });

  it('điều chỉnh tay cập nhật số liệu; ngoài kỳ bị chặn', async () => {
    const id = await makeH2();
    await tax.addAdjustment(id, { date: '2026-10-01', channel: 'WEBSITE', amount: 3 * M, note: 'Bán tại hội chợ' }, staffId);
    let d = await tax.getDeclaration(id);
    expect(d.totals.revenue).toBe(3 * M);
    await expect(
      tax.addAdjustment(id, { date: '2027-01-01', channel: 'WEBSITE', amount: M, note: 'x' }, staffId),
    ).rejects.toThrow('Ngày điều chỉnh phải trong kỳ 15/07/2026 – 31/12/2026');
    await tax.removeAdjustment(id, String(d.adjustments[0]._id), staffId);
    d = await tax.getDeclaration(id);
    expect(d.totals.revenue).toBe(0);
  });
});

describe('nộp và bổ sung', () => {
  it('chặn nộp khi chưa xác nhận thiết lập, chưa hết kỳ, hoặc số liệu vừa đổi', async () => {
    const { declaration } = await tax.createDeclaration('2026-H2', staffId);
    const id = String(declaration._id);
    await expect(tax.submit(id, submitDto(declaration.computedAt), staffId, JAN_2027)).rejects.toThrow('Thiết lập');
    await tax.updateSettings(settingsDto(), staffId);
    await expect(tax.submit(id, submitDto(declaration.computedAt), staffId, at('2026-12-20'))).rejects.toThrow('chưa kết thúc');
    await expect(tax.submit(id, submitDto(new Date(0)), staffId, JAN_2027)).rejects.toThrow(ConflictException);
  });

  it('nộp → khoá số liệu → báo lệch → bổ sung lần 1, bản gốc giữ nguyên', async () => {
    await order({ total: 100 * M, deliveredAt: at('2026-10-01') });
    const id = await makeH2();
    const draft = await tax.getDeclaration(id);
    await tax.submit(id, submitDto(draft.computedAt), staffId, JAN_2027);
    const submitted = await tax.getDeclaration(id);
    expect(submitted.status).toBe('SUBMITTED');
    expect(submitted.submission?.transactionCode).toBe('11020260001');
    expect(submitted.drift).toBeNull();
    await expect(tax.recalculate(id, staffId)).rejects.toThrow('đã nộp');
    await expect(tax.deleteDraft(id, staffId)).rejects.toThrow('đã nộp');

    await order({ total: 7 * M, deliveredAt: at('2026-12-30') });
    expect((await tax.getDeclaration(id)).drift).toEqual({ revenue: 7 * M, payable: 0, withheld: 0 });

    const amended = await tax.amend(id, staffId);
    expect(amended.amendmentNo).toBe(1);
    await expect(tax.amend(id, staffId)).rejects.toThrow(ConflictException);
    const [a, b] = [await tax.getDeclaration(id), await tax.getDeclaration(String(amended._id))];
    expect([a.totals.revenue, a.isLatest, b.totals.revenue, b.isLatest]).toEqual([100 * M, false, 107 * M, true]);
    // Đang soạn bổ sung thì kỳ vẫn được coi là đã nộp.
    expect((await tax.overview(2026, JAN_2027)).obligations[0]).toMatchObject({ filed: true });
  });

  it('bị từ chối → mở lại sửa và nộp lại vẫn là lần đầu', async () => {
    const id = await makeH2();
    await tax.submit(id, submitDto((await tax.getDeclaration(id)).computedAt), staffId, JAN_2027);
    await tax.setResult(id, { result: 'REJECTED', note: 'Sai mã số thuế' }, staffId);
    await tax.reopen(id, staffId);
    const d = await tax.getDeclaration(id);
    expect([d.status, d.amendmentNo]).toEqual(['DRAFT', 0]);
    await expect(tax.deleteDraft(id, staffId)).rejects.toThrow('từng được nộp');
    await tax.submit(id, submitDto(d.computedAt), staffId, JAN_2027);
  });
});

describe('vượt 1 tỷ', () => {
  beforeEach(async () => {
    await order({ total: 700 * M, deliveredAt: at('2026-09-01') });
    await order({ total: 600 * M, deliveredAt: at('2026-11-01') });
  });

  it('chuyển sang khai quý IV, đúng số thuế, ghi nhận nộp tiền', async () => {
    await tax.updateSettings(settingsDto(), staffId);
    const o = await tax.overview(2026, JAN_2027);
    expect(o.obligations.map((x) => [x.periodKey, x.payable])).toEqual([['2026-Q4', 21_150_000]]);
    expect(o.warnings.map((w) => w.code)).toEqual(expect.arrayContaining(['THRESHOLD_CROSSED', 'FIRST_QUARTER_SCOPE']));

    const { declaration } = await tax.createDeclaration('2026-Q4', staffId);
    const id = String(declaration._id);
    await expect(tax.recordPayment(id, { paidAt: '2026-12-01', amount: 1 }, staffId)).rejects.toThrow('sau khi đã nộp');
    await tax.submit(id, submitDto(declaration.computedAt), staffId, JAN_2027);
    expect((await tax.getDeclaration(id)).amountDue).toBe(21_150_000);
    await tax.recordPayment(id, { paidAt: '2026-12-01', amount: 21_150_000 }, staffId);
    expect((await tax.getDeclaration(id)).amountDue).toBe(0);
    await expect(tax.reopen(id, staffId)).rejects.toThrow('bổ sung');
  });

  it('khai gộp từ đầu năm khi chọn CUMULATIVE', async () => {
    await tax.updateSettings(settingsDto({ firstQuarterScope: FirstQuarterScope.CUMULATIVE }), staffId);
    const [q4] = (await tax.overview(2026, JAN_2027)).obligations;
    // GTGT 1,3 tỷ × 3% = 39tr; TNCN (1,3 − 1 tỷ) × 1,5% × 70% = 3,15tr
    expect([q4.revenue, q4.payable]).toEqual([1300 * M, 42_150_000]);
  });

  it('bản nháp thông báo doanh thu lập trước đó bị đánh dấu không còn dùng', async () => {
    await orders.collection.deleteMany({});
    const id = await makeH2();
    await tax.addAdjustment(id, { date: '2026-12-01', channel: 'OTHER', amount: 1001 * M, note: 'Bán sỉ' }, staffId);
    const d = await tax.getDeclaration(id);
    expect(d.obsolete).toBe(true);
    await expect(tax.recalculate(id, staffId)).rejects.toThrow('vượt 1 tỷ');
    const o = await tax.overview(2026, JAN_2027);
    expect(o.obsolete.map((x) => x.periodKey)).toEqual(['2026-H2']);
    expect(o.obligations.map((x) => x.periodKey)).toEqual(['2026-Q4']);
  });
});

describe('tự động', () => {
  it('chưa xác nhận thiết lập thì không làm gì', async () => {
    expect(await automation.runOnce(JAN_2027)).toEqual({ created: [], refreshed: [], reminders: 0 });
  });

  it('lập bản nháp khi hết kỳ, nhắc Zalo đúng một lần mỗi mốc', async () => {
    await tax.updateSettings(settingsDto({ zaloReminderEnabled: true }), staffId);
    await order({ total: 12 * M, deliveredAt: at('2026-10-01') });
    expect((await automation.runOnce(at('2026-12-20'))).created).toEqual([]);

    expect(await automation.runOnce(new Date('2027-01-02T03:00:00Z'))).toEqual({ created: ['2026-H2'], refreshed: [], reminders: 1 });
    expect(zalo.sendMessage.mock.calls[0][1]).toContain('Đã lập xong tờ khai 6 tháng cuối năm 2026');
    expect((await automation.runOnce(new Date('2027-01-03T03:00:00Z'))).reminders).toBe(0);

    expect((await automation.runOnce(new Date('2027-01-27T03:00:00Z'))).reminders).toBe(1);
    expect((await automation.runOnce(new Date('2027-01-28T03:00:00Z'))).reminders).toBe(0);
    expect(zalo.sendMessage.mock.calls[1][1]).toContain('còn 5 ngày (hạn 01/02/2027)');
    expect(zalo.sendMessage.mock.calls[1][1]).toContain('12.000.000đ');

    const [d] = await declarations.find().exec();
    await tax.submit(String(d._id), submitDto(d.computedAt), staffId, new Date('2027-01-28T04:00:00Z'));
    expect((await automation.runOnce(new Date('2027-02-01T03:00:00Z'))).reminders).toBe(0);
  });

  it('không nhắn ban đêm; lỗi tạm thời thì lượt sau gửi lại', async () => {
    await tax.updateSettings(settingsDto({ zaloReminderEnabled: true }), staffId);
    expect((await automation.runOnce(new Date('2027-01-27T16:00:00Z'))).reminders).toBe(0); // 23h
    zalo.sendMessage.mockResolvedValueOnce({ ok: false, errorClass: 'TRANSIENT', errorCode: '503' });
    expect((await automation.runOnce(new Date('2027-01-28T03:00:00Z'))).reminders).toBe(0);
    expect((await automation.runOnce(new Date('2027-01-28T04:00:00Z'))).reminders).toBe(1);
  });

  it('bản nháp lập sớm được tính lại đúng một lần sau khi hết kỳ, sau đó giữ nguyên', async () => {
    const id = await makeH2();
    await declarations.updateOne({ _id: id }, { $set: { computedAt: at('2026-12-01') } });
    await order({ total: 5 * M, deliveredAt: at('2026-12-20') });
    jest.useFakeTimers({ now: JAN_2027, doNotFake: ['setTimeout', 'setInterval', 'setImmediate', 'nextTick', 'queueMicrotask'] });
    try {
      expect((await automation.runOnce(JAN_2027)).refreshed).toEqual(['2026-H2']);
      await order({ total: 1 * M, deliveredAt: at('2026-12-21') });
      expect((await automation.runOnce(JAN_2027)).refreshed).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
    const d = await tax.getDeclaration(id);
    expect(d.totals.revenue).toBe(5 * M);
    expect(d.drift).toEqual({ revenue: 1 * M, payable: 0, withheld: 0 });
  });
});

it('Excel: đủ 3 sheet, tổng bảng kê khớp tờ khai', async () => {
  await order({ total: 30 * M, deliveredAt: at('2026-10-01') });
  const id = await makeH2();
  const wb = XLSX.read(buildDeclarationWorkbook(await tax.getDeclaration(id), await tax.getLedger(id)), { type: 'buffer' });
  expect(wb.SheetNames).toEqual(['Tờ khai', 'Bảng kê doanh thu', 'Theo kênh bán']);
  const ledger = XLSX.utils.sheet_to_json<(string | number)[]>(wb.Sheets['Bảng kê doanh thu'], { header: 1 });
  expect(ledger[1].slice(0, 2)).toEqual(['01/10/2026', 'Bán hàng']);
  expect(ledger[ledger.length - 1][6]).toBe(30 * M);
});

it('thiết lập gợi ý: lấy tài khoản ngân hàng từ cấu hình VietQR, chưa xác nhận', async () => {
  const s = await tax.getSettings();
  expect(s.confirmed).toBe(false);
  expect(s.bankAccounts).toEqual([{ number: '0123456789', holder: 'NGUYEN VAN A', bank: 'Vietcombank', status: 'NEW' }]);
});

it('DTO thiết lập: mã số thuế sai, ngày không có thật, kênh trùng bị từ chối', async () => {
  const errors = async (extra: object) =>
    (await validate(plainToInstance(UpdateTaxSettingDto, { ...settingsDto(), ...extra }), { whitelist: true })).map((e) => e.property);
  expect(await errors({})).toEqual([]);
  expect(await errors({ bankAccountsNotifiedAt: null })).toEqual([]);
  expect(await errors({ taxpayer: { ...settingsDto().taxpayer, taxCode: '123' } })).toEqual(['taxpayer']);
  expect(await errors({ businessStartDate: '2026-02-31' })).toEqual(['businessStartDate']);
  const rule = settingsDto().channelRules[0];
  expect(await errors({ channelRules: [rule, rule] })).toEqual(['channelRules']);
});
