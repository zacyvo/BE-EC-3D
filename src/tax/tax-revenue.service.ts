import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { FilterQuery, Model } from 'mongoose';
import { Order, OrderDocument, OrderStatus, RETURN_SETTLED_STATUSES } from '../orders/schemas/order.schema';
import { ExternalRevenue, ExternalRevenueDocument } from '../external-revenue/schemas/external-revenue.schema';
import { EInvoice, EInvoiceDocument, EInvoiceKind, EInvoiceLocalStatus } from '../einvoice/schemas/einvoice.schema';
import { MarketplaceSettlement, MarketplaceSettlementDocument } from '../marketplace-reconciliation/schemas/marketplace-settlement.schema';
import { TaxAdjustment, TaxAdjustmentDocument } from './schemas/tax-adjustment.schema';
import { CHANNEL_LABELS, ChannelRule, TAX_CHANNELS, TaxActivity, TaxChannel } from './tax.constants';
import { LedgerRow } from './tax-engine.util';
import { vnDate, vnParts } from './tax-period.util';

type LeanOrder = Pick<
  Order,
  '_id' | 'subtotal' | 'total' | 'deliveredAt' | 'createdAt' | 'createdByAdmin' | 'externalRef' | 'returnRequest'
>;

const ORDER_FIELDS = 'subtotal total deliveredAt createdAt createdByAdmin externalRef returnRequest';

const shortId = (o: LeanOrder) => `#${String(o._id).slice(-8).toUpperCase()}`;
const channelOf = (o: LeanOrder): TaxChannel => {
  const c = o.externalRef?.channel as TaxChannel | undefined;
  return c && TAX_CHANNELS.includes(c) ? c : 'WEBSITE';
};
/** Thời điểm ghi nhận doanh thu = giao hàng (NĐ 68/2026 Điều 5). Đơn sàn / đơn cũ không có → ngày đặt. */
const saleDate = (o: LeanOrder) => o.deliveredAt ?? o.createdAt;

/** Ngày hoàn tất trả hàng = lần đầu chuyển sang trạng thái đã chốt hoàn tiền. */
function returnDate(o: LeanOrder): Date {
  const r = o.returnRequest!;
  const settled = r.history?.find((h) => RETURN_SETTLED_STATUSES.includes(h.status));
  return settled?.at ?? r.refundedAt ?? r.receivedAt ?? r.requestedAt;
}

/**
 * Bảng kê doanh thu tính thuế: gom mọi nguồn (đơn website/admin, đơn sàn, hợp đồng, doanh thu ngoài,
 * điều chỉnh tay) thành từng dòng có ngày, kênh, số tiền. Doanh thu tính thuế khác "doanh thu" trên
 * Dashboard: gồm phí vận chuyển và phụ thu khách trả, ghi nhận theo ngày GIAO, hàng trả lại ghi giảm
 * vào kỳ hoàn trả (NĐ 68/2026 Điều 5).
 */
@Injectable()
export class TaxRevenueService {
  constructor(
    @InjectModel(Order.name) private readonly orderModel: Model<OrderDocument>,
    @InjectModel(ExternalRevenue.name) private readonly externalModel: Model<ExternalRevenueDocument>,
    @InjectModel(EInvoice.name) private readonly einvoiceModel: Model<EInvoiceDocument>,
    @InjectModel(TaxAdjustment.name) private readonly adjustmentModel: Model<TaxAdjustmentDocument>,
    @InjectModel(MarketplaceSettlement.name) private readonly settlementModel: Model<MarketplaceSettlementDocument>,
  ) {}

  /**
   * Thuế sàn khấu trừ thật của các đơn sàn trong bảng kê, lấy từ Đối soát sàn (chỉ đơn đã có chi tiết).
   * Khoá "<kênh>:<mã đơn>" — kênh trong bảng kê trùng tên kênh của đối soát (SHOPEE).
   */
  async platformWithheld(rows: LedgerRow[]): Promise<Map<string, { vat: number; pit: number }>> {
    const byChannel = new Map<string, Set<string>>();
    for (const r of rows) {
      if (r.activity !== TaxActivity.PLATFORM_WITHHELD || (r.type !== 'SALE' && r.type !== 'RETURN')) continue;
      if (!byChannel.has(r.channel)) byChannel.set(r.channel, new Set());
      byChannel.get(r.channel)!.add(r.ref);
    }
    const out = new Map<string, { vat: number; pit: number }>();
    for (const [channel, refs] of byChannel) {
      const found = await this.settlementModel
        .find({ channel, orderSn: { $in: Array.from(refs) }, hasDetail: true })
        .select('orderSn withholdingVat withholdingPit')
        .lean()
        .exec();
      for (const s of found) out.set(`${channel}:${s.orderSn}`, { vat: s.withholdingVat ?? 0, pit: s.withholdingPit ?? 0 });
    }
    return out;
  }

  /** Các dòng doanh thu có ngày trong [from, to), cũ → mới. */
  async buildLedger(
    from: Date,
    to: Date,
    businessStart: Date,
    rules: Record<TaxChannel, ChannelRule>,
  ): Promise<LedgerRow[]> {
    if (from >= to) return [];
    const inRange = { $gte: from, $lt: to };
    const [orders, returned, externals, adjustments] = await Promise.all([
      this.orderModel
        .find({
          status: OrderStatus.DELIVERED,
          $or: [{ deliveredAt: inRange }, { deliveredAt: null, createdAt: inRange }],
        } as FilterQuery<OrderDocument>)
        .select(ORDER_FIELDS)
        .lean<LeanOrder[]>()
        .exec(),
      this.orderModel
        .find({ status: OrderStatus.DELIVERED, 'returnRequest.status': { $in: RETURN_SETTLED_STATUSES } })
        .select(ORDER_FIELDS)
        .lean<LeanOrder[]>()
        .exec(),
      this.externalModel
        .find({ year: { $gte: vnParts(from).year, $lte: vnParts(to).year } })
        .lean()
        .exec(),
      this.adjustmentModel.find({ date: inRange }).lean().exec(),
    ]);

    const rows: LedgerRow[] = [];
    const push = (channel: TaxChannel, row: Omit<LedgerRow, 'channel' | 'activity' | 'group'>) =>
      rows.push({ ...row, channel, activity: rules[channel].activity, group: rules[channel].group });

    for (const o of orders) {
      const channel = channelOf(o);
      push(channel, {
        date: saleDate(o),
        type: 'SALE',
        ref: o.externalRef?.code ?? shortId(o),
        description: o.externalRef ? `Đơn ${CHANNEL_LABELS[channel]}` : o.createdByAdmin ? 'Đơn admin tạo' : 'Đơn website',
        // Đơn sàn: giá trị hàng hoá — đúng cơ sở sàn dùng để khấu trừ thuế. Đơn shop: toàn bộ tiền khách trả.
        amount: o.externalRef ? o.subtotal : o.total,
        ...(o.deliveredAt ? {} : { dateEstimated: true }),
      });
    }
    for (const o of returned) {
      const date = returnDate(o);
      const amount = o.returnRequest?.refundAmount ?? 0;
      // Đơn bán trước ngày bắt đầu kinh doanh chưa từng được tính doanh thu → không ghi giảm.
      if (amount <= 0 || date < from || date >= to || saleDate(o) < businessStart) continue;
      push(channelOf(o), {
        date,
        type: 'RETURN',
        ref: o.externalRef?.code ?? shortId(o),
        description: 'Hàng bán bị trả lại',
        amount: -amount,
      });
    }
    for (const e of externals) {
      // Doanh thu nhập theo tháng → tính vào ngày cuối tháng (giờ VN).
      const date = vnDate(e.year, e.month + 1, 0);
      if (date < from || date >= to || e.revenue <= 0) continue;
      push(e.source as TaxChannel, {
        date,
        type: 'EXTERNAL',
        ref: `T${String(e.month).padStart(2, '0')}/${e.year}`,
        description: e.note || `Doanh thu ${CHANNEL_LABELS[e.source as TaxChannel]} nhập tay`,
        amount: e.revenue,
      });
    }
    for (const a of adjustments) {
      push(a.channel, { date: a.date, type: 'ADJUSTMENT', ref: 'Điều chỉnh', description: a.note, amount: a.amount });
    }
    return rows.sort((a, b) => a.date.getTime() - b.date.getTime());
  }

  /** Đơn đang "Đang giao" tạo trước cuối kỳ — có thể đã giao nhưng chưa cập nhật trạng thái. */
  countShipping(before: Date, from: Date): Promise<number> {
    return this.orderModel
      .countDocuments({ status: OrderStatus.SHIPPED, isDeleted: false, createdAt: { $gte: from, $lt: before } })
      .exec();
  }

  /** Tổng hoá đơn điện tử (có mã CQT) đã phát hành trong kỳ — cơ quan thuế nhìn thấy con số này. */
  async issuedInvoiceTotal(from: Date, to: Date): Promise<number> {
    const [row] = await this.einvoiceModel
      .aggregate<{ total: number }>([
        {
          $match: {
            isDeleted: false,
            invoiceKind: EInvoiceKind.TAX_AUTHORITY,
            localStatus: EInvoiceLocalStatus.ISSUED,
            arisingDate: { $gte: from, $lt: to },
          },
        },
        { $group: { _id: null, total: { $sum: '$totalAmount' } } },
      ])
      .exec();
    return row?.total ?? 0;
  }
}
