import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type OrderDocument = Order & Document;

export enum OrderStatus {
  PENDING = 'PENDING',
  CONFIRMED = 'CONFIRMED',
  PROCESSING = 'PROCESSING',
  SHIPPED = 'SHIPPED',
  DELIVERED = 'DELIVERED',
  CANCELLED = 'CANCELLED',
}

/** Statuses that count as an actual (non-cancelled, non-pending) sale — used
 * wherever revenue/sold-quantity is computed from order data. */
export const SOLD_ORDER_STATUSES = [
  OrderStatus.DELIVERED,
  OrderStatus.CONFIRMED,
  OrderStatus.SHIPPED,
  OrderStatus.PROCESSING,
];

@Schema({ _id: false })
export class OrderItem {
  @Prop({ type: Types.ObjectId, ref: 'Product', required: true }) productId: Types.ObjectId;
  @Prop({ required: true }) productName: string;
  @Prop({ required: true }) productImage: string;
  @Prop({ required: true }) productSlug: string;
  @Prop({ required: true, min: 1 }) quantity: number;
  @Prop({ required: true }) unitPrice: number;
  @Prop({ required: true }) subtotal: number;
  @Prop() note?: string;
  /** Selected color/size variant, if the product had variant options at purchase time. */
  @Prop() color?: string;
  @Prop() size?: string;
}

const OrderItemSchema = SchemaFactory.createForClass(OrderItem);

@Schema({ _id: false })
export class OldAddress {
  @Prop() ward?: string;
  @Prop({ required: true }) district: string;
  @Prop({ required: true }) province: string;
  @Prop() wardCode?: number;
  @Prop({ required: true }) districtCode: number;
}

const OldAddressSchema = SchemaFactory.createForClass(OldAddress);

@Schema({ _id: false })
export class ShippingInfo {
  @Prop({ required: true }) recipientName: string;
  @Prop({ required: true }) phone: string;
  @Prop({ required: true }) street: string;
  @Prop({ required: true }) ward: string;
  @Prop({ default: '' }) district: string;
  @Prop({ required: true }) city: string;
  @Prop() note?: string;
  /** Pre-merger (2025) address this was entered/converted from, if any. Absent = new address entered directly. */
  @Prop({ type: OldAddressSchema }) oldAddress?: OldAddress;
}

const ShippingInfoSchema = SchemaFactory.createForClass(ShippingInfo);

@Schema({ _id: false })
export class Delivery {
  @Prop() carrierName?: string;
  @Prop() trackingCode?: string;
  @Prop() trackingUrl?: string;
  @Prop() estimatedDeliveryDate?: Date;
  /** Declared parcel value handed to the carrier (SPX "Giá trị bưu gửi") — kept
   * separate from `order.total` since it's a point-in-time declaration to the
   * carrier, not a live derived value. */
  @Prop({ min: 0 }) insuranceAmount?: number;
  /** Cash-on-delivery amount handed to the carrier (SPX "Số tiền COD") — may
   * differ from `order.total` when part of the order was already paid. */
  @Prop({ min: 0 }) codAmount?: number;
}

const DeliverySchema = SchemaFactory.createForClass(Delivery);

@Schema({ _id: false })
export class AppliedCoupon {
  @Prop({ required: true }) code: string;
  @Prop({ required: true }) name: string;
  @Prop({ required: true, min: 0 }) discountAmount: number;
  /** 'order' = goods discount (counted in Order.discountAmount); 'shipping' = free-shipping code
   * (counted in Order.shippingDiscount). Older orders have no kind → 'order'. */
  @Prop({ enum: ['order', 'shipping'], default: 'order' }) kind?: 'order' | 'shipping';
}

const AppliedCouponSchema = SchemaFactory.createForClass(AppliedCoupon);

@Schema({ _id: false })
export class AdminDirectDiscount {
  @Prop({ required: true, enum: ['AMOUNT', 'PERCENT'] }) type: 'AMOUNT' | 'PERCENT';
  @Prop({ required: true, min: 0 }) value: number;
  @Prop() reason?: string;
  /** Computed discount in VND */
  @Prop({ required: true, min: 0 }) amount: number;
}

const AdminDirectDiscountSchema = SchemaFactory.createForClass(AdminDirectDiscount);

/** Identifies the order on the marketplace it was imported from (e.g. Shopee's own
 * "Mã đơn hàng"), so a re-uploaded export updates the same Order instead of duplicating it. */
@Schema({ _id: false })
export class OrderExternalRef {
  @Prop({ required: true }) channel: string;
  @Prop({ required: true }) code: string;
  @Prop() packageCode?: string;
}

const OrderExternalRefSchema = SchemaFactory.createForClass(OrderExternalRef);

/** Statuses in which the customer may cancel the order themselves (owner is notified). */
export const USER_CANCELLABLE_STATUSES = [OrderStatus.PENDING];
/** Statuses in which the customer can only ASK the shop to cancel (owner is notified).
 * Every other status (CONFIRMED, SHIPPED, ...) can't be cancelled by the customer at all. */
export const USER_CANCEL_REQUESTABLE_STATUSES = [OrderStatus.PROCESSING];

/** A customer's request to cancel an order they can no longer cancel themselves. One per
 * order — the shop resolves it by cancelling (or not) through the normal status update. */
@Schema({ _id: false })
export class OrderCancelRequest {
  @Prop({ required: true }) requestedAt: Date;
  @Prop() reason?: string;
  /** Account name at request time — what the owner's Zalo notification shows. */
  @Prop() requestedByName?: string;
}

const OrderCancelRequestSchema = SchemaFactory.createForClass(OrderCancelRequest);

/** Set when the customer cancelled the order themselves (the reason is in `cancelReason`). */
@Schema({ _id: false })
export class OrderCustomerCancel {
  @Prop({ required: true }) cancelledAt: Date;
  /** Account name at cancel time — what the owner's Zalo notification shows. */
  @Prop() cancelledByName?: string;
}

const OrderCustomerCancelSchema = SchemaFactory.createForClass(OrderCustomerCancel);

/** Lifecycle of a return/refund request (Shopee-style "Trả hàng/Hoàn tiền"):
 *  REQUESTED → APPROVED → SHIPPING_BACK → RECEIVED → (REFUNDING →) COMPLETED
 *  with REJECTED (by the shop — at request time or after inspection) and CANCELLED
 *  (withdrawn by the customer before the parcel is on its way) as the other ends.
 *  Order.status stays DELIVERED throughout; see src/order-returns. */
export enum ReturnStatus {
  REQUESTED = 'REQUESTED',
  APPROVED = 'APPROVED',
  SHIPPING_BACK = 'SHIPPING_BACK',
  RECEIVED = 'RECEIVED',
  REFUNDING = 'REFUNDING',
  COMPLETED = 'COMPLETED',
  REJECTED = 'REJECTED',
  CANCELLED = 'CANCELLED',
}

/** Return statuses in which the goods are back with the shop and the refund is decided —
 * revenue/sold-quantity computations subtract the returned part of these orders. */
export const RETURN_SETTLED_STATUSES = [ReturnStatus.REFUNDING, ReturnStatus.COMPLETED];

export enum ReturnReason {
  DAMAGED = 'DAMAGED',
  DEFECTIVE = 'DEFECTIVE',
  WRONG_ITEM = 'WRONG_ITEM',
  MISSING_PARTS = 'MISSING_PARTS',
  NOT_AS_DESCRIBED = 'NOT_AS_DESCRIBED',
  CHANGED_MIND = 'CHANGED_MIND',
}

/** One returned line — `itemIndex` points into Order.items (items have no _id); name/price
 * are snapshotted so the request reads correctly on its own. */
@Schema({ _id: false })
export class ReturnItem {
  @Prop({ required: true, min: 0 }) itemIndex: number;
  @Prop({ required: true }) productName: string;
  @Prop() productImage?: string;
  @Prop() color?: string;
  @Prop() size?: string;
  @Prop({ required: true, min: 1 }) quantity: number;
  @Prop({ required: true, min: 0 }) unitPrice: number;
}

const ReturnItemSchema = SchemaFactory.createForClass(ReturnItem);

/** Where the shop transfers the refund (storefront checkout is COD-only, so there is no
 * original online payment to reverse). */
@Schema({ _id: false })
export class RefundAccount {
  @Prop({ required: true }) bankName: string;
  @Prop({ required: true }) accountNumber: string;
  @Prop({ required: true }) accountHolder: string;
}

const RefundAccountSchema = SchemaFactory.createForClass(RefundAccount);

@Schema({ _id: false })
export class ReturnShipment {
  @Prop() carrierName?: string;
  @Prop({ required: true }) trackingCode: string;
  @Prop({ required: true }) shippedAt: Date;
}

const ReturnShipmentSchema = SchemaFactory.createForClass(ReturnShipment);

@Schema({ _id: false })
export class ReturnHistoryEntry {
  @Prop({ required: true, enum: Object.values(ReturnStatus) }) status: ReturnStatus;
  @Prop({ required: true }) at: Date;
  @Prop({ required: true, enum: ['user', 'staff'] }) byType: 'user' | 'staff';
  @Prop() by?: string;
  @Prop() note?: string;
}

const ReturnHistoryEntrySchema = SchemaFactory.createForClass(ReturnHistoryEntry);

/** A customer's return/refund request — one per order (a withdrawn request can't be re-sent). */
@Schema({ _id: false })
export class OrderReturnRequest {
  @Prop({ required: true, enum: Object.values(ReturnStatus) }) status: ReturnStatus;
  @Prop({ type: [ReturnItemSchema], required: true }) items: ReturnItem[];
  @Prop({ required: true, enum: Object.values(ReturnReason) }) reason: ReturnReason;
  @Prop({ required: true }) description: string;
  @Prop({ type: [String], default: [] }) images: string[];
  @Prop({ type: RefundAccountSchema }) refundAccount?: RefundAccount;
  @Prop({ required: true }) requestedAt: Date;
  /** Account name at request time — what the owner's Zalo notification shows. */
  @Prop() requestedByName?: string;
  /** Suggested refund for the returned goods at request time (prorated discount, capped by paidAmount). */
  @Prop({ required: true, min: 0 }) estimatedRefund: number;
  /** Shop's note to the customer when approving (e.g. return instructions). */
  @Prop() shopNote?: string;
  @Prop() rejectReason?: string;
  @Prop({ enum: ['REQUEST', 'INSPECTION'] }) rejectedAt?: 'REQUEST' | 'INSPECTION';
  @Prop({ type: ReturnShipmentSchema }) shipment?: ReturnShipment;
  @Prop() receivedAt?: Date;
  @Prop() inspectionNote?: string;
  /** Refund for the goods, decided after inspection. */
  @Prop({ min: 0 }) refundAmount?: number;
  /** Return shipping cost reimbursed to the customer (shop-fault returns). */
  @Prop({ min: 0 }) returnShippingRefund?: number;
  @Prop() refundedAt?: Date;
  /** Bank transfer reference of the refund. */
  @Prop() refundTransferRef?: string;
  @Prop({ type: [ReturnHistoryEntrySchema], default: [] }) history: ReturnHistoryEntry[];
}

const OrderReturnRequestSchema = SchemaFactory.createForClass(OrderReturnRequest);

/** Lifecycle of a customer's request for a VAT e-invoice (hoá đơn điện tử):
 *  PENDING (VAT already added to the total) → APPROVED → ISSUED (invoice emailed),
 *  or PENDING → REJECTED (VAT removed from the total again). See orders/einvoice-request.util.ts. */
export enum EInvoiceRequestStatus {
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
  ISSUED = 'ISSUED',
}

export enum EInvoiceBuyerType {
  INDIVIDUAL = 'INDIVIDUAL',
  COMPANY = 'COMPANY',
}

/** Buyer details the customer gave for the invoice, plus the shop's decision. One per order —
 * a rejected request can't be re-sent (the shop can still fix details when issuing). */
@Schema({ _id: false })
export class OrderEInvoiceRequest {
  @Prop({ required: true, enum: Object.values(EInvoiceRequestStatus) }) status: EInvoiceRequestStatus;
  @Prop({ required: true, enum: Object.values(EInvoiceBuyerType) }) buyerType: EInvoiceBuyerType;
  /** Người mua hàng — the person's full name (also the invoice customer name for INDIVIDUAL). */
  @Prop({ required: true, trim: true }) buyerName: string;
  /** Tên đơn vị — required for COMPANY. */
  @Prop({ trim: true }) companyName?: string;
  /** Mã số thuế — required for COMPANY, optional (MST/CCCD) for INDIVIDUAL. */
  @Prop({ trim: true }) taxCode?: string;
  @Prop({ required: true, trim: true }) address: string;
  /** Where the issued invoice is sent. */
  @Prop({ required: true, trim: true, lowercase: true }) email: string;
  @Prop({ trim: true }) phone?: string;
  @Prop({ required: true, min: 0 }) vatRate: number;
  /** VAT on the invoice: included in Order.total (prices include VAT). Requests made before
   * 2026-11-02 added it on top instead — those orders have Order.vatAmount > 0. */
  @Prop({ required: true, min: 0 }) vatAmount: number;
  @Prop({ required: true }) requestedAt: Date;
  /** Account name at request time — what the owner's Zalo notification shows. */
  @Prop() requestedByName?: string;
  @Prop() decidedAt?: Date;
  @Prop() decidedBy?: string;
  @Prop() rejectReason?: string;
  @Prop({ type: Types.ObjectId, ref: 'EInvoice' }) einvoiceId?: Types.ObjectId;
  @Prop() issuedAt?: Date;
  /** Public invoice page (opened with the key sent in the email). */
  @Prop() invoiceUrl?: string;
  @Prop() emailSentAt?: Date;
  /** Last email failure — cleared by a successful (re)send. */
  @Prop() emailError?: string;
}

const OrderEInvoiceRequestSchema = SchemaFactory.createForClass(OrderEInvoiceRequest);

/** How the customer pays. Absent on orders placed before bank transfer existed (= COD) and on
 * admin-created / marketplace orders, whose payment is tracked through `paidAmount` only. */
export enum PaymentMethod {
  COD = 'COD',
  BANK_TRANSFER = 'BANK_TRANSFER',
}

/** Whether the money of a bank-transfer order has been received (decided by an admin only).
 * REFUNDED: the order was cancelled and an admin recorded sending the money back. */
export enum PaymentStatus {
  PENDING_PAYMENT = 'PENDING_PAYMENT',
  PAID = 'PAID',
  REFUNDED = 'REFUNDED',
}

/** The customer's own claim ("Tôi đã chuyển khoản") — never proof of payment. */
export enum PaymentVerificationStatus {
  NOT_REPORTED = 'NOT_REPORTED',
  AWAITING_CONFIRMATION = 'AWAITING_CONFIRMATION',
  CONFIRMED = 'CONFIRMED',
}

export enum PaymentConfirmationSource {
  ZALO_ADMIN_BOT = 'ZALO_ADMIN_BOT',
  ADMIN_CMS = 'ADMIN_CMS',
  /** POST /webhooks/payment (API key) — no person involved. */
  WEBHOOK = 'WEBHOOK',
}

export enum PaymentHistoryAction {
  INSTRUCTIONS_CREATED = 'INSTRUCTIONS_CREATED',
  AMOUNT_UPDATED = 'AMOUNT_UPDATED',
  /** Receiving account switched (e.g. to Hộ kinh doanh after an e-invoice request). */
  ACCOUNT_CHANGED = 'ACCOUNT_CHANGED',
  CUSTOMER_REPORTED = 'CUSTOMER_REPORTED',
  CONFIRMED = 'CONFIRMED',
  REFUNDED = 'REFUNDED',
}

/** Which of the shop's receiving accounts a bank-transfer payment goes to — the owner's personal
 * account (default) or the Hộ kinh doanh Luxe Glow account. Chosen by the customer at checkout. */
export enum PaymentAccountType {
  PERSONAL = 'PERSONAL',
  BUSINESS = 'BUSINESS',
}

/** The receiving account as it was when the instructions were created — a later change of the
 * shop's bank config doesn't rewrite what an old order told its customer. */
@Schema({ _id: false })
export class BankAccountSnapshot {
  @Prop({ required: true }) bankBin: string;
  @Prop({ required: true }) bankName: string;
  @Prop({ required: true }) accountNumber: string;
  @Prop({ required: true }) accountName: string;
  /** Absent on orders placed before 2026-11-24 — those all went to the Hộ kinh doanh account. */
  @Prop({ enum: Object.values(PaymentAccountType) }) accountType?: PaymentAccountType;
}

const BankAccountSnapshotSchema = SchemaFactory.createForClass(BankAccountSnapshot);

@Schema({ _id: false })
export class PaymentHistoryEntry {
  @Prop({ required: true, enum: Object.values(PaymentHistoryAction) }) action: PaymentHistoryAction;
  @Prop({ required: true }) at: Date;
  @Prop({ required: true, enum: ['user', 'staff', 'zalo', 'system'] }) byType: 'user' | 'staff' | 'zalo' | 'system';
  @Prop() by?: string;
  @Prop() byName?: string;
  @Prop({ enum: Object.values(PaymentConfirmationSource) }) source?: PaymentConfirmationSource;
  @Prop({ min: 0 }) amount?: number;
  @Prop() note?: string;
}

const PaymentHistoryEntrySchema = SchemaFactory.createForClass(PaymentHistoryEntry);

/** Bank-transfer (VietQR) payment of an order — see src/payments. PAID is only ever set by an
 * authorized admin (Zalo Bot command or Admin CMS) through PaymentConfirmationService. */
@Schema({ _id: false })
export class OrderPayment {
  @Prop({ required: true, enum: Object.values(PaymentStatus) }) status: PaymentStatus;
  /** Transfer description (nội dung CK) — unique per order, e.g. "LG6A1B2C3D". */
  @Prop({ required: true }) reference: string;
  /** Amount the customer is asked to transfer — follows Order.total until the order is paid. */
  @Prop({ required: true, min: 0 }) amount: number;
  @Prop({ required: true, default: 'VND' }) currency: string;
  /** Primary account: the default tab, and — once the customer reports a transfer — the account
   * they say they paid into (what the shop checks). */
  @Prop({ type: BankAccountSnapshotSchema, required: true }) bankAccount: BankAccountSnapshot;
  /** Every account the customer is shown a QR for (one tab each: personal, Hộ kinh doanh).
   * Absent on orders placed before 2026-11-24 → only `bankAccount`. */
  @Prop({ type: [BankAccountSnapshotSchema], default: undefined }) bankAccounts?: BankAccountSnapshot[];
  @Prop({ required: true, enum: Object.values(PaymentVerificationStatus) })
  verificationStatus: PaymentVerificationStatus;
  @Prop() customerReportedAt?: Date;
  @Prop() confirmedAt?: Date;
  /** Staff id (Admin CMS) or "zalo:<user id>" (Zalo Bot). */
  @Prop() confirmedBy?: string;
  @Prop() confirmedByName?: string;
  @Prop({ enum: Object.values(PaymentConfirmationSource) }) confirmationSource?: PaymentConfirmationSource;
  /** Refund of a cancelled order (Admin CMS "Xác nhận đã hoàn tiền"). */
  @Prop() refundedAt?: Date;
  @Prop() refundedBy?: string;
  @Prop() refundedByName?: string;
  @Prop({ min: 0 }) refundAmount?: number;
  /** Bank transaction reference of the refund transfer. */
  @Prop() refundTransferRef?: string;
  @Prop() refundNote?: string;
  /** Where the money was sent back to. */
  @Prop({ type: RefundAccountSchema }) refundAccount?: RefundAccount;
  @Prop({ type: [PaymentHistoryEntrySchema], default: [] }) history: PaymentHistoryEntry[];
}

const OrderPaymentSchema = SchemaFactory.createForClass(OrderPayment);

/** Shop-initiated edit of an order the customer may already have paid for ("Điều chỉnh đơn hàng",
 * see orders/order-adjustment.service.ts):
 *  PROPOSED (Super Admin sent the new version — the order itself is unchanged) →
 *  ACCEPTED (customer agreed — on the storefront, or told the shop and a staff member accepted for
 *  them, see `onBehalf` — the new version is applied) | REJECTED (customer declined: order
 *  unchanged) | WITHDRAWN (shop took the proposal back, or the order was cancelled). */
export enum OrderAdjustmentStatus {
  PROPOSED = 'PROPOSED',
  ACCEPTED = 'ACCEPTED',
  REJECTED = 'REJECTED',
  WITHDRAWN = 'WITHDRAWN',
}

/** Statuses in which the shop may still change what is in the parcel. */
export const ORDER_ADJUSTABLE_STATUSES = [OrderStatus.PENDING, OrderStatus.CONFIRMED, OrderStatus.PROCESSING];

/** How the difference between the new total and what the customer already paid is settled. */
export enum AdjustmentSettlementType {
  /** New total < paid → the shop transfers the excess back. */
  REFUND = 'REFUND',
  /** New total > paid → the customer pays the rest (COD or bank transfer). */
  EXTRA_PAYMENT = 'EXTRA_PAYMENT',
}

export enum AdjustmentSettlementStatus {
  PENDING = 'PENDING',
  /** Extra payment by bank transfer: the customer clicked "Tôi đã chuyển khoản" (a claim only). */
  AWAITING_CONFIRMATION = 'AWAITING_CONFIRMATION',
  COMPLETED = 'COMPLETED',
}

/** The priced content of an order at one point of an adjustment (before / after). */
@Schema({ _id: false })
export class OrderAdjustmentSnapshot {
  @Prop({ type: [OrderItemSchema], required: true }) items: OrderItem[];
  @Prop({ type: ShippingInfoSchema, required: true }) shippingInfo: ShippingInfo;
  @Prop({ required: true, min: 0 }) subtotal: number;
  @Prop({ default: 0, min: 0 }) discountAmount: number;
  @Prop({ default: 0, min: 0 }) shippingFee: number;
  @Prop({ default: 0, min: 0 }) shippingDiscount: number;
  @Prop({ required: true, min: 0 }) total: number;
  @Prop() customerNote?: string;
}

const OrderAdjustmentSnapshotSchema = SchemaFactory.createForClass(OrderAdjustmentSnapshot);

@Schema({ _id: false })
export class AdjustmentSettlement {
  @Prop({ required: true, enum: Object.values(AdjustmentSettlementType) }) type: AdjustmentSettlementType;
  @Prop({ required: true, min: 1 }) amount: number;
  @Prop({ required: true, enum: Object.values(AdjustmentSettlementStatus) }) status: AdjustmentSettlementStatus;
  /** REFUND: where the customer wants the money sent. */
  @Prop({ type: RefundAccountSchema }) refundAccount?: RefundAccount;
  /** EXTRA_PAYMENT: how the customer pays the rest. */
  @Prop({ enum: Object.values(PaymentMethod) }) method?: PaymentMethod;
  /** EXTRA_PAYMENT by bank transfer: its own transfer description, e.g. "LG6A1B2C3DT1". */
  @Prop() reference?: string;
  @Prop({ type: BankAccountSnapshotSchema }) bankAccount?: BankAccountSnapshot;
  @Prop() customerReportedAt?: Date;
  @Prop() completedAt?: Date;
  /** Staff id, or "system" (COD collected on delivery). */
  @Prop() completedBy?: string;
  @Prop() completedByName?: string;
  /** Bank transaction reference of the refund / received transfer. */
  @Prop() transferRef?: string;
  @Prop() note?: string;
}

const AdjustmentSettlementSchema = SchemaFactory.createForClass(AdjustmentSettlement);

/** Where the customer told the shop they agree, when a staff member accepts on their behalf. */
export enum AdjustmentConfirmChannel {
  PHONE = 'PHONE',
  ZALO = 'ZALO',
  FACEBOOK = 'FACEBOOK',
  IN_PERSON = 'IN_PERSON',
  OTHER = 'OTHER',
}

/** Vietnamese labels of AdjustmentConfirmChannel — "khách đồng ý qua <label>". */
export const ADJUSTMENT_CONFIRM_CHANNEL_LABELS: Record<AdjustmentConfirmChannel, string> = {
  [AdjustmentConfirmChannel.PHONE]: 'điện thoại',
  [AdjustmentConfirmChannel.ZALO]: 'Zalo',
  [AdjustmentConfirmChannel.FACEBOOK]: 'Facebook/Messenger',
  [AdjustmentConfirmChannel.IN_PERSON]: 'trực tiếp tại shop',
  [AdjustmentConfirmChannel.OTHER]: 'kênh khác',
};

/** "Xác nhận thay khách": a staff member accepted the proposal for the customer (who agreed by
 * phone / chat…). Absent when the customer accepted on the storefront. */
@Schema({ _id: false })
export class AdjustmentOnBehalf {
  @Prop({ required: true }) staffId: string;
  @Prop() staffName?: string;
  @Prop({ required: true, enum: Object.values(AdjustmentConfirmChannel) }) channel: AdjustmentConfirmChannel;
  /** What the customer said / evidence (e.g. "Khách nhắn Zalo 10:15 đồng ý đổi màu"). */
  @Prop() note?: string;
}

const AdjustmentOnBehalfSchema = SchemaFactory.createForClass(AdjustmentOnBehalf);

@Schema({ _id: false })
export class OrderAdjustment {
  /** 1, 2, … per order — part of the extra-payment reference and of notification dedup keys. */
  @Prop({ required: true, min: 1 }) number: number;
  @Prop({ required: true, enum: Object.values(OrderAdjustmentStatus) }) status: OrderAdjustmentStatus;
  /** The shop's explanation shown to the customer (e.g. "Bạn đặt nhầm màu, shop đổi sang màu Đen"). */
  @Prop({ required: true }) reason: string;
  @Prop({ required: true }) proposedAt: Date;
  @Prop({ required: true }) proposedBy: string;
  @Prop() proposedByName?: string;
  @Prop({ type: OrderAdjustmentSnapshotSchema, required: true }) before: OrderAdjustmentSnapshot;
  @Prop({ type: OrderAdjustmentSnapshotSchema, required: true }) after: OrderAdjustmentSnapshot;
  /** What the shop held when the proposal was made — the difference is settled against THIS,
   * not against the old total. Acceptance is refused if it changed meanwhile. */
  @Prop({ required: true, min: 0 }) paidAmountAtProposal: number;
  /** after.total − paidAmountAtProposal when something was paid (< 0 refund, > 0 extra), else 0. */
  @Prop({ required: true }) balance: number;
  @Prop() respondedAt?: Date;
  /** Set when a staff member accepted for the customer instead of the customer themselves. */
  @Prop({ type: AdjustmentOnBehalfSchema }) onBehalf?: AdjustmentOnBehalf;
  @Prop() rejectReason?: string;
  @Prop() withdrawnAt?: Date;
  @Prop() withdrawnBy?: string;
  @Prop() withdrawReason?: string;
  @Prop({ type: AdjustmentSettlementSchema }) settlement?: AdjustmentSettlement;
}

const OrderAdjustmentSchema = SchemaFactory.createForClass(OrderAdjustment);

@Schema({ timestamps: true })
export class Order {
  _id: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true }) userId: Types.ObjectId;
  @Prop({ type: [OrderItemSchema], required: true }) items: OrderItem[];
  @Prop({ type: ShippingInfoSchema, required: true }) shippingInfo: ShippingInfo;

  /** Original total before discount */
  @Prop({ required: true, min: 0 }) subtotal: number;

  /** Total discount from all applied coupons */
  @Prop({ default: 0, min: 0 }) discountAmount: number;

  /** Applied coupon records */
  @Prop({ type: [AppliedCouponSchema], default: [] })
  appliedCoupons: AppliedCoupon[];

  /** Shipping fee charged, added on top of product subtotal — already net of `shippingDiscount`. */
  @Prop({ default: 0, min: 0 }) shippingFee: number;

  /** Shipping fee waived by a free-shipping coupon (display only: shippingFee is already reduced by
   * it, so the original fee = shippingFee + shippingDiscount). */
  @Prop({ default: 0, min: 0 }) shippingDiscount: number;

  /** VAT added on top for an e-invoice request — only orders requested before 2026-11-02; prices
   * include VAT now, so this stays 0. */
  @Prop({ default: 0, min: 0 }) vatAmount: number;

  /** Final payable amount = subtotal - discountAmount + shippingFee + vatAmount */
  @Prop({ required: true, min: 0 }) total: number;

  @Prop({ default: OrderStatus.PENDING, enum: Object.values(OrderStatus) })
  status: OrderStatus;

  @Prop() customerNote?: string;
  /** Storefront checkout: when the customer accepted the Terms + Privacy Policy for this order. */
  @Prop() termsAcceptedAt?: Date;
  @Prop() csNote?: string;
  @Prop() cancelReason?: string;
  @Prop({ type: OrderCancelRequestSchema }) cancelRequest?: OrderCancelRequest;
  @Prop({ type: OrderCustomerCancelSchema }) customerCancel?: OrderCustomerCancel;
  /** First time the order reached DELIVERED — starts the return window. */
  @Prop() deliveredAt?: Date;
  @Prop({ type: OrderReturnRequestSchema }) returnRequest?: OrderReturnRequest;
  @Prop({ type: OrderEInvoiceRequestSchema }) einvoiceRequest?: OrderEInvoiceRequest;
  @Prop() adminNote?: string;
  @Prop({ default: false }) createdByAdmin: boolean;
  /** Placed on the storefront without login ("Mua không cần đăng nhập") — userId is a guest
   * ("user tạm" keyed on the recipient phone); followed through the "Link xem đơn". */
  @Prop() placedAsGuest?: boolean;
  @Prop() createdByStaffId?: string;

  /** Direct discount applied by admin (separate from coupon discounts) */
  @Prop({ type: AdminDirectDiscountSchema })
  adminDirectDiscount?: AdminDirectDiscount;

  @Prop({ type: DeliverySchema }) delivery?: Delivery;

  @Prop({ default: 0, min: 0 }) paidAmount: number;

  @Prop({ enum: Object.values(PaymentMethod) }) paymentMethod?: PaymentMethod;
  /** Present only when paymentMethod = BANK_TRANSFER. */
  @Prop({ type: OrderPaymentSchema }) payment?: OrderPayment;

  /** Latest shop-initiated adjustment ("Điều chỉnh đơn hàng"); earlier ones are in adjustmentHistory. */
  @Prop({ type: OrderAdjustmentSchema }) adjustment?: OrderAdjustment;
  @Prop({ type: [OrderAdjustmentSchema], default: undefined }) adjustmentHistory?: OrderAdjustment[];

  /** Set when this order was imported/synced from a marketplace (e.g. Shopee) instead
   * of placed directly on Luxe Glow. Absent = a normal order. */
  @Prop({ type: OrderExternalRefSchema }) externalRef?: OrderExternalRef;

  /** "Link xem đơn" (see orders/order-public-access.service.ts): the customer opens
   * /order/<publicAccessToken> and enters publicAccessPhone + publicAccessCode — no login needed.
   * Issued automatically for admin-created orders; absent on storefront/marketplace orders. */
  @Prop() publicAccessToken?: string;
  /** 8-char security code — never returned by default queries nor in toJSON. */
  @Prop({ select: false }) publicAccessCode?: string;
  /** Normalized phone the customer must enter (snapshot at issue time). */
  @Prop() publicAccessPhone?: string;
  @Prop() publicAccessIssuedAt?: Date;
  /** Brute-force protection: wrong attempts in a row → temporary lock. */
  @Prop({ default: undefined }) publicAccessAttempts?: number;
  @Prop() publicAccessLockedUntil?: Date;

  @Prop({ default: false }) isDeleted: boolean;
  @Prop() deletedAt?: Date;
  @Prop() deletedBy?: string;

  @Prop({ default: 1 }) currentVersion: number;

  /** Transactional outbox for notifications (see zalo-bot/order-notification.service.ts):
   * written in the SAME insert as the order, so the intent exists iff the order does; the
   * worker of each channel pulls its own marker once the notification jobs exist —
   * 'ORDER_CREATED' / 'ORDER_CANCEL_REQUESTED' / 'ORDER_CANCELLED_BY_CUSTOMER' /
   * 'ORDER_RETURN_REQUESTED' / 'EINVOICE_REQUESTED' / 'PAYMENT_REPORTED' /
   * 'ORDER_ADJUSTMENT_RESPONDED#adj<n>' / 'ADJUSTMENT_PAYMENT_REPORTED#adj<n>' (owner Zalo Bot, the
   * cancel/return/e-invoice/transfer-report events are added by the same write that records them), 'ORDER_CREATED:ZALO_ZBS'
   * (customer ZBS). Absent on most
   * orders; hidden from API responses by the toJSON transform below. */
  @Prop({ type: [String], default: undefined }) pendingNotificationEvents?: string[];

  createdAt: Date;
  updatedAt: Date;
}

export const OrderSchema = SchemaFactory.createForClass(Order);
OrderSchema.index({ userId: 1, createdAt: -1 });
OrderSchema.index({ status: 1 });
OrderSchema.index({ isDeleted: 1 });
// Sparse: only orders imported from a marketplace carry externalRef, so this never
// collides with plain orders (which omit the field entirely).
OrderSchema.index({ 'externalRef.channel': 1, 'externalRef.code': 1 }, { unique: true, sparse: true });
// Sparse: only orders with a return request carry the field (admin "Trả hàng" list).
OrderSchema.index({ 'returnRequest.status': 1, 'returnRequest.requestedAt': -1 }, { sparse: true });
// Sparse: only orders with an e-invoice request carry the field (admin "Yêu cầu HĐĐT" filter).
OrderSchema.index({ 'einvoiceRequest.status': 1 }, { sparse: true });
// Unique transfer reference per bank-transfer order (also how the Zalo Bot finds the order).
OrderSchema.index({ 'payment.reference': 1 }, { unique: true, sparse: true });
// Unique extra-payment reference of an adjustment (bank-transfer remainder).
OrderSchema.index({ 'adjustment.settlement.reference': 1 }, { unique: true, sparse: true });
// Sparse: only orders with a not-yet-dispatched notification carry the field.
OrderSchema.index({ pendingNotificationEvents: 1 }, { sparse: true });
// "Link xem đơn": the secret link token finds the order (sparse — most orders have none).
OrderSchema.index({ publicAccessToken: 1 }, { unique: true, sparse: true });
// "Tra cứu đơn hàng" (phone + security code / delivery address, no link at hand).
OrderSchema.index({ publicAccessPhone: 1 }, { sparse: true });
// Internal worker state / access secrets — keep them out of checkout/admin API responses.
OrderSchema.set('toJSON', {
  transform: (_doc, ret) => {
    delete ret.pendingNotificationEvents;
    delete ret.publicAccessCode;
    delete ret.publicAccessAttempts;
    delete ret.publicAccessLockedUntil;
    return ret;
  },
});
OrderSchema.pre(/^find/, function (this: any, next: () => void) {
  if (this.getFilter().isDeleted === undefined) this.where({ isDeleted: false });
  next();
});
