import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AuditService } from '../audit/audit.service';
import { Order, OrderDocument, OrderStatus } from '../orders/schemas/order.schema';
import { ShopeeOrderIssueStatus, ShopeeOrderSyncIssue, ShopeeOrderSyncIssueDocument } from '../shopee-sync/schemas/shopee-order-sync-issue.schema';
import { ShopeeOpenApiAuthService } from '../shopee-sync/open-api/shopee-open-api-auth.service';
import { ShopeeOpenApiOrderSyncService } from '../shopee-sync/open-api/shopee-open-api-order-sync.service';
import { Staff, StaffDocument } from '../staff/schemas/staff.schema';
import {
  MATCH_LABELS,
  MatchStatus,
  ReconciliationChannel,
  ReconciliationRunStatus,
  UNSETTLED_ALERT_DAYS,
  WALLET_GROUP_LABELS,
} from './reconciliation.constants';
import { ackStillValid, classifySettlement, monthRange, summarize, summarizeWallet } from './reconciliation.util';
import { MarketplaceReconciliationRun, MarketplaceReconciliationRunDocument } from './schemas/marketplace-reconciliation-run.schema';
import { MarketplaceSettlement, MarketplaceSettlementDocument } from './schemas/marketplace-settlement.schema';
import { MarketplaceWalletTransaction, MarketplaceWalletTransactionDocument } from './schemas/marketplace-wallet-transaction.schema';
import { ShopeeSettlementSyncService } from './shopee-settlement-sync.service';

const CHANNEL = ReconciliationChannel.SHOPEE;
/** Order.externalRef.channel của đơn Shopee. */
const ORDER_CHANNEL = 'SHOPEE';
const DAY_MS = 86_400_000;
const AUDIT_MODULE = 'marketplace-reconciliation';

export const ORDER_STATUS_LABELS: Record<OrderStatus, string> = {
  [OrderStatus.PENDING]: 'Chờ xác nhận',
  [OrderStatus.CONFIRMED]: 'Đã xác nhận',
  [OrderStatus.PROCESSING]: 'Đang xử lý',
  [OrderStatus.SHIPPED]: 'Đang giao',
  [OrderStatus.DELIVERED]: 'Đã giao',
  [OrderStatus.CANCELLED]: 'Đã huỷ',
};

type LeanSettlement = MarketplaceSettlement & { _id: Types.ObjectId };
type LeanOrder = Pick<Order, 'status' | 'paidAmount' | 'isDeleted' | 'total' | 'createdAt' | 'externalRef'> & { _id: Types.ObjectId };

const money = (n: number) => `${Math.round(n).toLocaleString('vi-VN')}đ`;

export interface SettlementRowView {
  orderSn: string;
  releasedAt: Date;
  payoutAmount: number;
  escrowAmount: number | null;
  hasDetail: boolean;
  detailError?: string;
  buyerTotal: number;
  productAmount: number;
  fees: number;
  commissionFee: number;
  serviceFee: number;
  transactionFee: number;
  affiliateFee: number;
  withholdingVat: number;
  withholdingPit: number;
  adjustmentTotal: number;
  returnOrderSns: string[];
  match: MatchStatus;
  matchLabel: string;
  fullRefund: boolean;
  expectedStatus: OrderStatus;
  expectedPaid: number;
  systemPaid: number | null;
  systemStatus: OrderStatus | null;
  difference: number;
  orderId: string | null;
  hint: string;
  acknowledged: boolean;
  ack?: { note: string; at: Date; byName?: string };
}

/** Đối soát sàn — phía đọc + thao tác của admin. Xem docs/MARKETPLACE_RECONCILIATION.md. */
@Injectable()
export class MarketplaceReconciliationService {
  constructor(
    @InjectModel(MarketplaceSettlement.name) private readonly settlementModel: Model<MarketplaceSettlementDocument>,
    @InjectModel(MarketplaceWalletTransaction.name) private readonly walletModel: Model<MarketplaceWalletTransactionDocument>,
    @InjectModel(MarketplaceReconciliationRun.name) private readonly runModel: Model<MarketplaceReconciliationRunDocument>,
    @InjectModel(Order.name) private readonly orderModel: Model<OrderDocument>,
    @InjectModel(ShopeeOrderSyncIssue.name) private readonly issueModel: Model<ShopeeOrderSyncIssueDocument>,
    @InjectModel(Staff.name) private readonly staffModel: Model<StaffDocument>,
    private readonly sync: ShopeeSettlementSyncService,
    private readonly auth: ShopeeOpenApiAuthService,
    private readonly orderSync: ShopeeOpenApiOrderSyncService,
    private readonly audit: AuditService,
  ) {}

  // ─── Xem theo tháng (theo ngày tiền về) ──────────────────────────────────

  async month(year: number, month: number, now = new Date()) {
    const { from, to } = monthRange(year, month);
    const settlements = await this.settlementModel
      .find({ channel: CHANNEL, releasedAt: { $gte: from, $lt: to } })
      .sort({ releasedAt: 1 })
      .lean<LeanSettlement[]>()
      .exec();
    const rows = await this.buildRows(settlements);
    const wallet = await this.walletModel
      .find({ channel: CHANNEL, occurredAt: { $gte: from, $lt: to } })
      .sort({ occurredAt: 1 })
      .select('-raw')
      .lean()
      .exec();
    const summary = summarize(rows);
    await this.sync.failStaleRuns(now);
    const [runs, coverage, connection] = await Promise.all([this.recentRuns(), this.coverage(), this.connection()]);
    return {
      year,
      month,
      from,
      to,
      summary,
      rows,
      wallet: {
        ...summarizeWallet(wallet, summary.payout),
        groupLabels: WALLET_GROUP_LABELS,
        transactions: wallet,
      },
      runs,
      coverage,
      connection,
      autoSyncHours: this.sync.autoSyncHours(),
    };
  }

  private async buildRows(settlements: LeanSettlement[]): Promise<SettlementRowView[]> {
    const sns = settlements.map((s) => s.orderSn);
    const [orders, openIssues] = await Promise.all([
      this.orderModel
        // Có isDeleted trong điều kiện → bỏ bộ lọc mặc định "ẩn đơn đã xoá" của OrderSchema, để báo được ORDER_DELETED.
        .find({ 'externalRef.channel': ORDER_CHANNEL, 'externalRef.code': { $in: sns }, isDeleted: { $in: [true, false] } })
        .select('status paidAmount isDeleted total createdAt externalRef')
        .lean<LeanOrder[]>()
        .exec(),
      this.issueModel
        .find({ orderCode: { $in: sns }, status: ShopeeOrderIssueStatus.OPEN })
        .select('orderCode')
        .lean()
        .exec(),
    ]);
    // Có thể có cả đơn đã xoá lẫn đơn còn hoạt động cùng mã (hiếm) — ưu tiên đơn còn hoạt động.
    const byCode = new Map<string, LeanOrder>();
    for (const o of orders) {
      const code = o.externalRef!.code;
      const prev = byCode.get(code);
      if (!prev || (prev.isDeleted && !o.isDeleted)) byCode.set(code, o);
    }
    const waitingReview = new Set(openIssues.map((i) => i.orderCode));

    return settlements.map((s) => {
      const order = byCode.get(s.orderSn) ?? null;
      const m = classifySettlement(s, order);
      const acknowledged = ackStillValid(s.ack, m);
      const fees = (s.commissionFee ?? 0) + (s.serviceFee ?? 0) + (s.transactionFee ?? 0) + (s.affiliateFee ?? 0);
      return {
        orderSn: s.orderSn,
        releasedAt: s.releasedAt,
        payoutAmount: s.payoutAmount,
        escrowAmount: s.escrowAmount ?? null,
        hasDetail: !!s.hasDetail,
        ...(s.detailError ? { detailError: s.detailError } : {}),
        buyerTotal: s.buyerTotal ?? 0,
        productAmount: s.productAmount ?? 0,
        fees,
        commissionFee: s.commissionFee ?? 0,
        serviceFee: s.serviceFee ?? 0,
        transactionFee: s.transactionFee ?? 0,
        affiliateFee: s.affiliateFee ?? 0,
        withholdingVat: s.withholdingVat ?? 0,
        withholdingPit: s.withholdingPit ?? 0,
        adjustmentTotal: s.adjustmentTotal ?? 0,
        returnOrderSns: s.returnOrderSns ?? [],
        match: m.status,
        matchLabel: MATCH_LABELS[m.status],
        fullRefund: m.fullRefund,
        expectedStatus: m.expectedStatus,
        expectedPaid: m.expectedPaid,
        systemPaid: m.systemPaid,
        systemStatus: order?.status ?? null,
        difference: m.difference,
        orderId: order ? String(order._id) : null,
        hint: hintOf(m, order, waitingReview.has(s.orderSn), s),
        acknowledged,
        ...(acknowledged && s.ack ? { ack: { note: s.ack.note, at: s.ack.at, byName: s.ack.byName } } : {}),
      };
    });
  }

  /** Khoảng thời gian tiền về đã từng lấy thành công (lượt đầu tiên → lượt mới nhất). */
  async coverage(): Promise<{ from: Date; to: Date; lastRunAt: Date } | null> {
    const [first, last] = await Promise.all([
      this.runModel.findOne({ channel: CHANNEL, status: ReconciliationRunStatus.COMPLETED }).sort({ rangeFrom: 1 }).lean().exec(),
      this.runModel.findOne({ channel: CHANNEL, status: ReconciliationRunStatus.COMPLETED }).sort({ rangeTo: -1 }).lean().exec(),
    ]);
    if (!first || !last) return null;
    return { from: first.rangeFrom, to: last.rangeTo, lastRunAt: last.finishedAt ?? last.rangeTo };
  }

  private async recentRuns() {
    return this.runModel
      .find({ channel: CHANNEL })
      .sort({ createdAt: -1 })
      .limit(8)
      .populate('startedBy', 'name')
      .lean()
      .exec();
  }

  private async connection() {
    const s = await this.auth.statusView();
    return { configured: s.configured, connected: s.connected, status: s.status, shopName: s.shopName };
  }

  async getRun(id: string) {
    if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Không tìm thấy lượt đối soát');
    await this.sync.failStaleRuns();
    const run = await this.runModel.findById(id).populate('startedBy', 'name').lean().exec();
    if (!run) throw new NotFoundException('Không tìm thấy lượt đối soát');
    return run;
  }

  // ─── Đơn đã hoàn thành nhưng chưa thấy tiền về ───────────────────────────

  async unsettled(now = new Date()) {
    const coverage = await this.coverage();
    if (!coverage) return { coverage: null, alertDays: UNSETTLED_ALERT_DAYS, orders: [] };
    const orders = await this.orderModel
      .find({
        'externalRef.channel': ORDER_CHANNEL,
        status: OrderStatus.DELIVERED,
        isDeleted: false,
        // Đơn đặt trước lần lấy đầu tiên có thể đã nhận tiền trước đó — không đủ dữ liệu để kết luận.
        createdAt: { $gte: coverage.from },
      })
      .select('status paidAmount total createdAt externalRef')
      .sort({ createdAt: 1 })
      .limit(2000)
      .lean<LeanOrder[]>()
      .exec();
    const codes = orders.map((o) => o.externalRef!.code);
    const settled = new Set(
      (await this.settlementModel.find({ channel: CHANNEL, orderSn: { $in: codes } }).select('orderSn').lean().exec()).map((s) => s.orderSn),
    );
    const list = orders
      .filter((o) => !settled.has(o.externalRef!.code))
      .map((o) => {
        const createdAt = o.createdAt as Date;
        const ageDays = Math.floor((now.getTime() - createdAt.getTime()) / DAY_MS);
        return {
          orderId: String(o._id),
          orderSn: o.externalRef!.code,
          createdAt,
          total: o.total,
          paidAmount: o.paidAmount ?? 0,
          ageDays,
          // Chỉ báo quá hạn khi dữ liệu tiền về đã phủ tới sau ngày đặt đủ lâu.
          overdue: coverage.to.getTime() - createdAt.getTime() > UNSETTLED_ALERT_DAYS * DAY_MS,
        };
      });
    return { coverage, alertDays: UNSETTLED_ALERT_DAYS, orders: list };
  }

  // ─── Thao tác ────────────────────────────────────────────────────────────

  async acknowledge(orderSn: string, note: string, staffId: string) {
    const s = await this.settlementModel.findOne({ channel: CHANNEL, orderSn }).exec();
    if (!s) throw new NotFoundException('Không tìm thấy dữ liệu thanh toán của đơn này');
    const [row] = await this.buildRows([s.toObject() as LeanSettlement]);
    if (row.match === MatchStatus.MATCHED) throw new BadRequestException('Đơn này đã khớp, không cần ghi nhận');
    const staff = await this.staffModel.findById(staffId).select('name').lean().exec();
    s.ack = {
      status: row.match,
      systemPaid: row.systemPaid,
      note: note.trim(),
      at: new Date(),
      by: new Types.ObjectId(staffId),
      byName: staff?.name,
    };
    await s.save();
    await this.audit.log({
      actorId: staffId,
      actorType: 'staff',
      action: 'RECONCILIATION_ACK',
      module: AUDIT_MODULE,
      targetId: orderSn,
      afterData: { match: row.match, systemPaid: row.systemPaid, expectedPaid: row.expectedPaid, note: note.trim() },
    });
  }

  async removeAck(orderSn: string, staffId: string) {
    const res = await this.settlementModel.updateOne({ channel: CHANNEL, orderSn }, { $unset: { ack: 1 } }).exec();
    if (!res.matchedCount) throw new NotFoundException('Không tìm thấy dữ liệu thanh toán của đơn này');
    await this.audit.log({ actorId: staffId, actorType: 'staff', action: 'RECONCILIATION_UNACK', module: AUDIT_MODULE, targetId: orderSn });
  }

  /** Đồng bộ lại các đơn lệch qua luồng đồng bộ đơn Shopee — đó là nơi duy nhất ghi trạng thái và tiền của đơn. */
  async resyncOrders(orderSns: string[], staffId: string) {
    const batch = await this.orderSync.startSyncByOrderSns(staffId, orderSns, 'Đối soát');
    await this.audit.log({
      actorId: staffId,
      actorType: 'staff',
      action: 'RECONCILIATION_RESYNC_ORDERS',
      module: AUDIT_MODULE,
      targetId: String(batch._id),
      afterData: { orderSns },
    });
    return { batchId: String(batch._id) };
  }
}

function hintOf(
  m: ReturnType<typeof classifySettlement>,
  order: LeanOrder | null,
  waitingReview: boolean,
  s: LeanSettlement,
): string {
  const notes: string[] = [];
  switch (m.status) {
    case MatchStatus.MISSING_ORDER:
      notes.push(waitingReview ? 'Đơn đang chờ ghép sản phẩm ở "Đồng bộ đơn Shopee"' : 'Chưa đồng bộ đơn này về hệ thống');
      break;
    case MatchStatus.ORDER_DELETED:
      notes.push('Đơn đã bị xoá trong hệ thống');
      break;
    case MatchStatus.STATUS_MISMATCH:
      notes.push(
        `Shopee: ${m.fullRefund ? 'đã hoàn tiền cho khách' : 'đã hoàn thành'}; hệ thống: ${ORDER_STATUS_LABELS[order!.status] ?? order!.status}`,
      );
      break;
    case MatchStatus.AMOUNT_MISMATCH:
      notes.push(`Hệ thống ghi đã thanh toán ${money(m.systemPaid ?? 0)}, Shopee trả ${money(m.expectedPaid)}`);
      break;
    default:
      break;
  }
  if (s.adjustmentTotal) notes.push(`Shopee điều chỉnh sau thanh toán ${money(s.adjustmentTotal)}`);
  if (!s.hasDetail) notes.push(s.detailError ? `Chưa lấy được chi tiết: ${s.detailError}` : 'Chưa có chi tiết phí, thuế');
  return notes.join('. ');
}
