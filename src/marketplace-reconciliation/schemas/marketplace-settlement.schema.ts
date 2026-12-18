import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MongooseSchema, Types } from 'mongoose';
import { MatchStatus, ReconciliationChannel } from '../reconciliation.constants';

/** Admin đã kiểm tra một chênh lệch. Chỉ còn hiệu lực khi chênh lệch vẫn y như lúc kiểm tra. */
@Schema({ _id: false })
export class SettlementAck {
  @Prop({ required: true, enum: Object.values(MatchStatus), type: String }) status: MatchStatus;
  /** "Đã thanh toán" của đơn lúc kiểm tra (null = chưa có đơn). */
  @Prop({ type: Number, default: null }) systemPaid: number | null;
  @Prop({ required: true }) note: string;
  @Prop({ required: true }) at: Date;
  @Prop({ type: Types.ObjectId, ref: 'Staff', required: true }) by: Types.ObjectId;
  @Prop() byName?: string;
}
const SettlementAckSchema = SchemaFactory.createForClass(SettlementAck);

/**
 * Tiền sàn đã thanh toán cho một đơn (Shopee: payment/get_escrow_list + get_escrow_detail).
 * Một bản ghi mỗi đơn; lấy lại thì ghi đè. Không sửa đơn hàng — so khớp tính lúc xem.
 */
@Schema({ timestamps: true, collection: 'marketplace_settlements' })
export class MarketplaceSettlement {
  @Prop({ required: true, enum: Object.values(ReconciliationChannel), type: String }) channel: ReconciliationChannel;
  /** Mã đơn trên sàn = Order.externalRef.code. */
  @Prop({ required: true }) orderSn: string;
  /** Thời điểm sàn chuyển tiền đơn vào ví người bán. */
  @Prop({ required: true }) releasedAt: Date;
  /** Số sàn đã chuyển (get_escrow_list.payout_amount, có thể âm khi sàn thu lại). */
  @Prop({ required: true }) payoutAmount: number;

  /** Có chi tiết từ get_escrow_detail. false = chỉ có số tổng, lần lấy sau sẽ thử lại. */
  @Prop({ default: false }) hasDetail: boolean;
  /** Thực nhận theo chi tiết đơn (trước điều chỉnh) — số mà đồng bộ đơn ghi vào "Đã thanh toán". */
  @Prop() escrowAmount?: number;
  @Prop() escrowAfterAdjustment?: number;
  @Prop({ default: 0 }) adjustmentTotal: number;
  @Prop({ default: 0 }) buyerTotal: number;
  /** Giá trị hàng sau giảm giá của shop (order_selling_price, thiếu thì original_price − seller_discount). */
  @Prop({ default: 0 }) productAmount: number;
  @Prop({ default: 0 }) commissionFee: number;
  @Prop({ default: 0 }) serviceFee: number;
  @Prop({ default: 0 }) transactionFee: number;
  @Prop({ default: 0 }) affiliateFee: number;
  @Prop({ default: 0 }) buyerPaidShipping: number;
  @Prop({ default: 0 }) actualShipping: number;
  @Prop({ default: 0 }) shopeeShippingRebate: number;
  @Prop({ default: 0 }) reverseShipping: number;
  @Prop({ default: 0 }) sellerReturnRefund: number;
  /** Thuế sàn khấu trừ, nộp thay (NĐ 117/2025). */
  @Prop({ default: 0 }) withholdingVat: number;
  @Prop({ default: 0 }) withholdingPit: number;
  @Prop({ type: [String], default: [] }) returnOrderSns: string[];
  /** Nguyên văn order_income — để đối chiếu khi tên trường Shopee khác dự kiến. */
  @Prop({ type: MongooseSchema.Types.Mixed }) raw?: Record<string, unknown>;
  @Prop() detailFetchedAt?: Date;
  @Prop() detailError?: string;

  @Prop({ type: SettlementAckSchema }) ack?: SettlementAck;
}

export type MarketplaceSettlementDocument = HydratedDocument<MarketplaceSettlement>;
export const MarketplaceSettlementSchema = SchemaFactory.createForClass(MarketplaceSettlement);
MarketplaceSettlementSchema.index({ channel: 1, orderSn: 1 }, { unique: true });
MarketplaceSettlementSchema.index({ channel: 1, releasedAt: 1 });
