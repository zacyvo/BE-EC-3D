import { ZALO_MESSAGE_MAX_LENGTH } from './zalo-bot.constants';
import { ADJUSTMENT_CONFIRM_CHANNEL_LABELS, AdjustmentConfirmChannel } from '../orders/schemas/order.schema';

/** Subset of the saved Order this formatter reads — a plain `order.toObject()` fits. Every
 * field is optional on purpose: missing data renders as "(không có)", never throws. */
export interface OrderMessageInput {
  _id?: { toString(): string } | string;
  createdAt?: Date | string;
  status?: string;
  items?: Array<{
    productName?: string;
    quantity?: number;
    subtotal?: number;
    color?: string;
    size?: string;
  }>;
  shippingInfo?: { recipientName?: string; phone?: string };
  subtotal?: number;
  discountAmount?: number;
  shippingFee?: number;
  /** Shipping fee waived by a free-shipping coupon (shippingFee is already net of it). */
  shippingDiscount?: number;
  total?: number;
  paidAmount?: number;
  /** COD / BANK_TRANSFER — absent on older and admin/marketplace orders (shown as COD). */
  paymentMethod?: string;
  payment?: {
    reference?: string;
    amount?: number;
    status?: string;
    customerReportedAt?: Date | string;
    bankAccount?: { bankName?: string; accountNumber?: string; accountType?: string };
  };
  customerNote?: string;
  cancelRequest?: { requestedAt?: Date | string; reason?: string; requestedByName?: string };
  cancelReason?: string;
  customerCancel?: { cancelledAt?: Date | string; cancelledByName?: string };
  returnRequest?: {
    requestedAt?: Date | string;
    requestedByName?: string;
    reason?: string;
    description?: string;
    estimatedRefund?: number;
    items?: Array<{ productName?: string; quantity?: number; color?: string; size?: string }>;
  };
  vatAmount?: number;
  einvoiceRequest?: {
    requestedAt?: Date | string;
    requestedByName?: string;
    buyerType?: string;
    buyerName?: string;
    companyName?: string;
    taxCode?: string;
    email?: string;
    vatRate?: number;
    vatAmount?: number;
  };
  /** Latest shop-initiated adjustment ("Điều chỉnh đơn hàng"). */
  adjustment?: {
    number?: number;
    status?: string;
    reason?: string;
    respondedAt?: Date | string;
    /** A staff member accepted for the customer ("Xác nhận thay khách"). */
    onBehalf?: { staffName?: string; staffId?: string; channel?: string; note?: string };
    rejectReason?: string;
    paidAmountAtProposal?: number;
    balance?: number;
    before?: { total?: number };
    after?: { total?: number };
    settlement?: {
      type?: string;
      amount?: number;
      status?: string;
      method?: string;
      reference?: string;
      customerReportedAt?: Date | string;
      refundAccount?: { bankName?: string; accountNumber?: string; accountHolder?: string };
    };
  };
}

export interface OrderMessageOptions {
  /** Admin dashboard origin, e.g. https://admin.luxe-glow.vn — no trailing slash. */
  adminUrl?: string;
  /** Show the full phone number instead of the masked one. Off by default (PII). */
  showFullPhone?: boolean;
  maxLength?: number;
}

/** Same labels as the admin dashboard (frontend-admin/src/lib/utils.ts ORDER_STATUS_MAP). */
export const ORDER_STATUS_LABELS: Record<string, string> = {
  PENDING: 'Chờ xác nhận',
  CONFIRMED: 'Đã xác nhận',
  PROCESSING: 'Đang chuẩn bị hàng',
  SHIPPED: 'Đang giao',
  DELIVERED: 'Đã giao',
  CANCELLED: 'Đã hủy',
};

const PAYMENT_METHOD_LABELS: Record<string, string> = {
  COD: 'COD (thanh toán khi nhận hàng)',
  BANK_TRANSFER: 'Chuyển khoản ngân hàng (VietQR)',
};

/** Orders without a recorded method (placed before bank transfer existed) were COD. */
const DEFAULT_PAYMENT_METHOD = 'COD';

const MISSING = '(không có)';
const MAX_ITEM_NAME_LENGTH = 100;
const MAX_NOTE_LENGTH = 200;

/** 259000 → "259.000đ" (vi-VN grouping). */
export function formatVnd(amount: number | undefined | null): string {
  const n = Number.isFinite(Number(amount)) ? Math.round(Number(amount)) : 0;
  return `${new Intl.NumberFormat('vi-VN').format(n)}đ`;
}

/** "0912345689" → "09******89". Keeps only the first/last 2 digits. */
export function maskPhone(phone: string | undefined | null): string {
  const digits = String(phone ?? '').replace(/\D/g, '');
  if (!digits) return MISSING;
  if (digits.length < 6) return '*'.repeat(digits.length);
  return `${digits.slice(0, 2)}${'*'.repeat(digits.length - 4)}${digits.slice(-2)}`;
}

/** Display code used across the admin UI: last 8 chars of the ObjectId, uppercased. */
export function orderDisplayCode(orderId: string): string {
  return `#${orderId.slice(-8).toUpperCase()}`;
}

export function buildAdminOrderUrl(adminUrl: string | undefined, orderId: string): string | null {
  if (!adminUrl || !orderId) return null;
  return `${adminUrl.replace(/\/+$/, '')}/orders?search=${encodeURIComponent(orderId)}`;
}

/** Never says "paid" unless paidAmount actually covers the total. */
export function describePaymentStatus(total: number, paidAmount: number): string {
  const t = Math.max(0, Number(total) || 0);
  const p = Math.max(0, Number(paidAmount) || 0);
  if (t > 0 && p >= t) return 'Đã thanh toán đủ';
  if (p > 0) return `Đã thanh toán ${formatVnd(p)} — còn lại ${formatVnd(t - p)}`;
  return 'Chưa thanh toán';
}

function formatDateTime(value: Date | string | undefined): string | null {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    hour: '2-digit',
    minute: '2-digit',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour12: false,
  }).format(d);
}

function truncate(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function itemLine(item: NonNullable<OrderMessageInput['items']>[number]): string {
  const name = truncate(item.productName || 'Sản phẩm', MAX_ITEM_NAME_LENGTH);
  const variant = [item.color, item.size].filter(Boolean).join(', ');
  const qty = Number.isFinite(Number(item.quantity)) ? Number(item.quantity) : 1;
  const amount = item.subtotal !== undefined ? ` — ${formatVnd(item.subtotal)}` : '';
  return `- ${name}${variant ? ` (${truncate(variant, 40)})` : ''} x ${qty}${amount}`;
}

/**
 * Builds the plain-text ORDER_CREATED message from the saved order. Fits in Zalo's
 * 2000-character limit: items are added until the budget runs out, then a
 * "… và N sản phẩm khác" line points the owner to the admin link for the rest.
 */
export function formatOrderCreatedMessage(order: OrderMessageInput, options: OrderMessageOptions = {}): string {
  const maxLength = options.maxLength ?? ZALO_MESSAGE_MAX_LENGTH;
  const orderId = order._id ? order._id.toString() : '';
  const items = order.items ?? [];
  const total = Number(order.total) || 0;
  const paymentMethod = order.paymentMethod || DEFAULT_PAYMENT_METHOD;
  const adminLink = buildAdminOrderUrl(options.adminUrl, orderId);

  const header: string[] = ['🔔 LUXE GLOW — ĐƠN HÀNG MỚI', ''];
  header.push(`Mã đơn: ${orderId ? orderDisplayCode(orderId) : MISSING}`);
  const createdAt = formatDateTime(order.createdAt);
  if (createdAt) header.push(`Thời gian: ${createdAt}`);
  header.push('');
  header.push(`Khách hàng: ${order.shippingInfo?.recipientName ? truncate(order.shippingInfo.recipientName, 80) : MISSING}`);
  header.push(
    `SĐT: ${options.showFullPhone ? order.shippingInfo?.phone || MISSING : maskPhone(order.shippingInfo?.phone)}`,
  );
  header.push('');
  header.push(`Sản phẩm (${items.length}):`);

  const footer: string[] = [''];
  if (order.subtotal !== undefined && order.subtotal !== total) footer.push(`Tạm tính: ${formatVnd(order.subtotal)}`);
  if (Number(order.discountAmount) > 0) footer.push(`Giảm giá: -${formatVnd(order.discountAmount)}`);
  if (Number(order.shippingDiscount) > 0) {
    const fee = Number(order.shippingFee) || 0;
    footer.push(`Phí vận chuyển: ${formatVnd(fee)} (mã miễn phí vận chuyển -${formatVnd(order.shippingDiscount)})`);
  } else if (Number(order.shippingFee) > 0) footer.push(`Phí vận chuyển: ${formatVnd(order.shippingFee)}`);
  if (Number(order.vatAmount) > 0) footer.push(`VAT (xuất hoá đơn điện tử): ${formatVnd(order.vatAmount)}`);
  footer.push(`Tổng tiền: ${formatVnd(total)}`);
  footer.push(`Thanh toán: ${PAYMENT_METHOD_LABELS[paymentMethod] ?? paymentMethod}`);
  footer.push(`Trạng thái thanh toán: ${describePaymentStatus(total, Number(order.paidAmount) || 0)}`);
  footer.push(`Trạng thái đơn: ${order.status ? ORDER_STATUS_LABELS[order.status] ?? order.status : MISSING}`);
  if (order.customerNote?.trim()) footer.push(`Ghi chú: ${truncate(order.customerNote, MAX_NOTE_LENGTH)}`);
  if (adminLink) footer.push('', 'Xem đơn hàng:', adminLink);

  const fixedLength = [...header, ...footer].join('\n').length;
  const itemLines: string[] = [];
  let used = fixedLength;
  for (let i = 0; i < items.length; i++) {
    const line = itemLine(items[i]);
    const remaining = items.length - i - 1;
    // Reserve room for the "… và N sản phẩm khác" line in case later items don't fit.
    const reserve = remaining > 0 ? `\n… và ${remaining} sản phẩm khác`.length : 0;
    if (used + 1 + line.length + reserve > maxLength) {
      itemLines.push(`… và ${items.length - i} sản phẩm khác`);
      break;
    }
    itemLines.push(line);
    used += 1 + line.length;
  }
  if (!items.length) itemLines.push(MISSING);

  const message = [...header, ...itemLines, ...footer].join('\n');
  // Last-resort guard (e.g. an absurd maxLength): never hand Zalo an oversized text.
  return message.length > maxLength ? `${message.slice(0, maxLength - 1)}…` : message;
}

/**
 * Plain-text ORDER_CANCEL_REQUESTED message: "<khách> yêu cầu hủy đơn hàng <mã>" + the admin
 * link, so the owner can act on it. Short by construction (all free text is truncated).
 */
export function formatOrderCancelRequestedMessage(order: OrderMessageInput, options: OrderMessageOptions = {}): string {
  const maxLength = options.maxLength ?? ZALO_MESSAGE_MAX_LENGTH;
  const orderId = order._id ? order._id.toString() : '';
  const code = orderId ? orderDisplayCode(orderId) : MISSING;
  const request = order.cancelRequest ?? {};
  const name = request.requestedByName?.trim() || order.shippingInfo?.recipientName?.trim() || 'Khách hàng';
  const adminLink = buildAdminOrderUrl(options.adminUrl, orderId);

  const lines: string[] = ['⚠️ LUXE GLOW — YÊU CẦU HỦY ĐƠN', ''];
  lines.push(`${truncate(name, 80)} yêu cầu hủy đơn hàng ${code}`);
  const requestedAt = formatDateTime(request.requestedAt);
  if (requestedAt) lines.push(`Thời gian yêu cầu: ${requestedAt}`);
  lines.push(`Trạng thái đơn: ${order.status ? ORDER_STATUS_LABELS[order.status] ?? order.status : MISSING}`);
  lines.push(`Tổng tiền: ${formatVnd(order.total)}`);
  if (request.reason?.trim()) lines.push(`Lý do: ${truncate(request.reason, MAX_NOTE_LENGTH)}`);
  if (adminLink) lines.push('', 'Xem đơn hàng:', adminLink);

  const message = lines.join('\n');
  return message.length > maxLength ? `${message.slice(0, maxLength - 1)}…` : message;
}

/**
 * Plain-text ORDER_CANCELLED_BY_CUSTOMER message: "<khách> đã hủy đơn hàng <mã>" + the admin
 * link. Informational — the order was still awaiting confirmation, so nothing is left to do.
 */
export function formatOrderCancelledByCustomerMessage(order: OrderMessageInput, options: OrderMessageOptions = {}): string {
  const maxLength = options.maxLength ?? ZALO_MESSAGE_MAX_LENGTH;
  const orderId = order._id ? order._id.toString() : '';
  const code = orderId ? orderDisplayCode(orderId) : MISSING;
  const cancel = order.customerCancel ?? {};
  const name = cancel.cancelledByName?.trim() || order.shippingInfo?.recipientName?.trim() || 'Khách hàng';
  const adminLink = buildAdminOrderUrl(options.adminUrl, orderId);

  const lines: string[] = ['❌ LUXE GLOW — KHÁCH ĐÃ HỦY ĐƠN', ''];
  lines.push(`${truncate(name, 80)} đã hủy đơn hàng ${code}`);
  const cancelledAt = formatDateTime(cancel.cancelledAt);
  if (cancelledAt) lines.push(`Thời gian hủy: ${cancelledAt}`);
  lines.push('Đơn đang chờ xác nhận nên đã được hủy ngay — shop không cần xử lý thêm.');
  lines.push(`Tổng tiền: ${formatVnd(order.total)}`);
  if (order.cancelReason?.trim()) lines.push(`Lý do: ${truncate(order.cancelReason, MAX_NOTE_LENGTH)}`);
  if (adminLink) lines.push('', 'Xem đơn hàng:', adminLink);

  const message = lines.join('\n');
  return message.length > maxLength ? `${message.slice(0, maxLength - 1)}…` : message;
}

/** Same labels as the storefront / admin "Trả hàng" pages. */
const RETURN_REASON_LABELS: Record<string, string> = {
  DAMAGED: 'Hàng bị vỡ/hư hỏng khi vận chuyển',
  DEFECTIVE: 'Sản phẩm lỗi (không sáng, chập chờn...)',
  WRONG_ITEM: 'Giao sai sản phẩm/màu/size',
  MISSING_PARTS: 'Thiếu phụ kiện/sản phẩm',
  NOT_AS_DESCRIBED: 'Khác với mô tả',
  CHANGED_MIND: 'Đổi ý (không còn nhu cầu)',
};

export function buildAdminReturnUrl(adminUrl: string | undefined, orderId: string): string | null {
  if (!adminUrl || !orderId) return null;
  return `${adminUrl.replace(/\/+$/, '')}/returns?search=${encodeURIComponent(orderId)}`;
}

/**
 * Plain-text ORDER_RETURN_REQUESTED message: "<khách> yêu cầu trả hàng/hoàn tiền đơn <mã>",
 * the returned lines, reason and the admin link to review it.
 */
export function formatOrderReturnRequestedMessage(order: OrderMessageInput, options: OrderMessageOptions = {}): string {
  const maxLength = options.maxLength ?? ZALO_MESSAGE_MAX_LENGTH;
  const orderId = order._id ? order._id.toString() : '';
  const code = orderId ? orderDisplayCode(orderId) : MISSING;
  const request = order.returnRequest ?? {};
  const name = request.requestedByName?.trim() || order.shippingInfo?.recipientName?.trim() || 'Khách hàng';
  const adminLink = buildAdminReturnUrl(options.adminUrl, orderId);

  const lines: string[] = ['↩️ LUXE GLOW — YÊU CẦU TRẢ HÀNG/HOÀN TIỀN', ''];
  lines.push(`${truncate(name, 80)} yêu cầu trả hàng đơn ${code}`);
  const requestedAt = formatDateTime(request.requestedAt);
  if (requestedAt) lines.push(`Thời gian yêu cầu: ${requestedAt}`);
  const reason = request.reason ? RETURN_REASON_LABELS[request.reason] ?? request.reason : MISSING;
  lines.push(`Lý do: ${reason}`);
  if (request.description?.trim()) lines.push(`Mô tả: ${truncate(request.description, MAX_NOTE_LENGTH)}`);
  lines.push('', 'Sản phẩm trả:');
  const items = request.items ?? [];
  items.slice(0, 10).forEach((i) => lines.push(itemLine({ ...i, subtotal: undefined })));
  if (items.length > 10) lines.push(`… và ${items.length - 10} sản phẩm khác`);
  if (!items.length) lines.push(MISSING);
  lines.push('', `Hoàn tiền dự kiến: ${formatVnd(request.estimatedRefund)}`);
  if (adminLink) lines.push('', 'Xem yêu cầu:', adminLink);

  const message = lines.join('\n');
  return message.length > maxLength ? `${message.slice(0, maxLength - 1)}…` : message;
}

/** "nguyenvana@gmail.com" → "ng******@gmail.com" — same idea as maskPhone. */
export function maskEmail(email: string | undefined | null): string {
  const [local, domain] = String(email ?? '').trim().split('@');
  if (!local || !domain) return MISSING;
  return `${local.slice(0, 2)}${'*'.repeat(Math.max(1, local.length - 2))}@${domain}`;
}

/**
 * Plain-text EINVOICE_REQUESTED message: who asks for a VAT invoice on which order, the buyer
 * the invoice would be made out to, the VAT included in the total (prices include VAT — the
 * customer pays nothing extra) and the admin link where the owner accepts or rejects it.
 */
export function formatEInvoiceRequestedMessage(order: OrderMessageInput, options: OrderMessageOptions = {}): string {
  const maxLength = options.maxLength ?? ZALO_MESSAGE_MAX_LENGTH;
  const orderId = order._id ? order._id.toString() : '';
  const code = orderId ? orderDisplayCode(orderId) : MISSING;
  const request = order.einvoiceRequest ?? {};
  const name = request.requestedByName?.trim() || order.shippingInfo?.recipientName?.trim() || 'Khách hàng';
  const adminLink = buildAdminOrderUrl(options.adminUrl, orderId);
  const isCompany = request.buyerType === 'COMPANY';
  const vatAmount = Number(request.vatAmount) || 0;
  const total = Number(order.total) || 0;

  const lines: string[] = ['🧾 LUXE GLOW — YÊU CẦU XUẤT HOÁ ĐƠN ĐIỆN TỬ', ''];
  lines.push(`${truncate(name, 80)} yêu cầu xuất hoá đơn VAT cho đơn ${code}`);
  const requestedAt = formatDateTime(request.requestedAt);
  if (requestedAt) lines.push(`Thời gian yêu cầu: ${requestedAt}`);
  lines.push(`Trạng thái đơn: ${order.status ? ORDER_STATUS_LABELS[order.status] ?? order.status : MISSING}`);
  lines.push('');
  lines.push(`Người mua: ${isCompany ? 'Công ty/đơn vị' : 'Cá nhân'}`);
  if (isCompany) lines.push(`Đơn vị: ${request.companyName ? truncate(request.companyName, 120) : MISSING}`);
  if (request.taxCode) lines.push(`MST: ${request.taxCode}`);
  lines.push(`Họ tên người mua: ${request.buyerName ? truncate(request.buyerName, 80) : MISSING}`);
  lines.push(`Email nhận hoá đơn: ${maskEmail(request.email)}`);
  lines.push('');
  lines.push(`Tổng thanh toán: ${formatVnd(total)} (đã gồm VAT, khách không trả thêm)`);
  lines.push(`Tiền trước thuế: ${formatVnd(total - vatAmount)}`);
  lines.push(`Thuế GTGT ${request.vatRate ?? 10}%: ${formatVnd(vatAmount)}`);
  lines.push('', 'Vui lòng CHẤP NHẬN hoặc TỪ CHỐI, sau đó lập hoá đơn và gửi cho khách.');
  if (adminLink) lines.push('Xử lý yêu cầu:', adminLink);

  const message = lines.join('\n');
  return message.length > maxLength ? `${message.slice(0, maxLength - 1)}…` : message;
}

/**
 * Plain-text PAYMENT_REPORTED message: the customer says they transferred the money for a VietQR
 * order. It is a claim, not a confirmation — the message says so and tells the owner the exact
 * Bot command to send once the money is actually in the account.
 */
export function formatPaymentReportedMessage(order: OrderMessageInput, options: OrderMessageOptions = {}): string {
  const maxLength = options.maxLength ?? ZALO_MESSAGE_MAX_LENGTH;
  const orderId = order._id ? order._id.toString() : '';
  const code = orderId ? orderDisplayCode(orderId) : MISSING;
  const payment = order.payment ?? {};
  const reference = payment.reference || MISSING;
  const name = order.shippingInfo?.recipientName?.trim() || 'Khách hàng';
  const adminLink = buildAdminOrderUrl(options.adminUrl, orderId);

  const lines: string[] = ['💳 LUXE GLOW — KHÁCH BÁO ĐÃ CHUYỂN KHOẢN', ''];
  lines.push(`${truncate(name, 80)} báo đã chuyển khoản cho đơn ${code}`);
  const reportedAt = formatDateTime(payment.customerReportedAt);
  if (reportedAt) lines.push(`Thời gian báo: ${reportedAt}`);
  lines.push(`Số tiền cần nhận: ${formatVnd(payment.amount ?? order.total)}`);
  lines.push(`Nội dung chuyển khoản: ${reference}`);
  if (payment.bankAccount?.bankName) {
    const acc = payment.bankAccount.accountNumber ?? '';
    const kind =
      payment.bankAccount.accountType === 'PERSONAL'
        ? ' (Cá nhân)'
        : payment.bankAccount.accountType === 'BUSINESS'
          ? ' (Hộ kinh doanh)'
          : '';
    lines.push(`Tài khoản nhận: ${payment.bankAccount.bankName}${acc ? ` ••••${acc.slice(-4)}` : ''}${kind}`);
  }
  lines.push('', '⚠️ Đây chỉ là thông báo của khách, CHƯA phải xác nhận đã nhận tiền.');
  lines.push('Sau khi kiểm tra tài khoản ngân hàng, gửi cho bot:', `Đơn hàng: ${reference}`, 'Đã thanh toán');
  if (adminLink) lines.push('', 'Xem đơn hàng:', adminLink);

  const message = lines.join('\n');
  return message.length > maxLength ? `${message.slice(0, maxLength - 1)}…` : message;
}

/**
 * Plain-text ORDER_ADJUSTMENT_RESPONDED message: the customer accepted (with how the difference is
 * settled) — themselves or through a staff member ("Xác nhận thay khách") — or rejected the shop's
 * adjustment. Read from the order at send time.
 */
export function formatAdjustmentRespondedMessage(order: OrderMessageInput, options: OrderMessageOptions = {}): string {
  const maxLength = options.maxLength ?? ZALO_MESSAGE_MAX_LENGTH;
  const orderId = order._id ? order._id.toString() : '';
  const code = orderId ? orderDisplayCode(orderId) : MISSING;
  const adj = order.adjustment ?? {};
  const name = order.shippingInfo?.recipientName?.trim() || 'Khách hàng';
  const adminLink = buildAdminOrderUrl(options.adminUrl, orderId);
  const accepted = adj.status === 'ACCEPTED';
  const onBehalf = accepted ? adj.onBehalf : undefined;

  const lines: string[] = [
    onBehalf
      ? '✅ LUXE GLOW — ĐÃ XÁC NHẬN THAY KHÁCH ĐIỀU CHỈNH ĐƠN'
      : accepted
        ? '✅ LUXE GLOW — KHÁCH ĐỒNG Ý ĐIỀU CHỈNH ĐƠN'
        : '❌ LUXE GLOW — KHÁCH TỪ CHỐI ĐIỀU CHỈNH ĐƠN',
    '',
  ];
  if (onBehalf) {
    const channel = ADJUSTMENT_CONFIRM_CHANNEL_LABELS[onBehalf.channel as AdjustmentConfirmChannel] ?? 'kênh khác';
    lines.push(`${truncate(name, 80)} đồng ý điều chỉnh lần ${adj.number ?? '?'} của đơn ${code} qua ${channel}`);
    lines.push(`Người xác nhận: ${truncate(onBehalf.staffName || onBehalf.staffId || MISSING, 80)}`);
    if (onBehalf.note) lines.push(`Ghi chú: ${truncate(onBehalf.note, MAX_NOTE_LENGTH)}`);
  } else {
    lines.push(`${truncate(name, 80)} đã ${accepted ? 'đồng ý' : 'từ chối'} điều chỉnh lần ${adj.number ?? '?'} của đơn ${code}`);
  }
  const at = formatDateTime(adj.respondedAt);
  if (at) lines.push(`Thời gian: ${at}`);
  lines.push(`Tổng tiền: ${formatVnd(adj.before?.total)} → ${formatVnd(adj.after?.total)}`);
  if ((adj.paidAmountAtProposal ?? 0) > 0) lines.push(`Khách đã thanh toán: ${formatVnd(adj.paidAmountAtProposal)}`);

  if (accepted) {
    const st = adj.settlement;
    if (st?.type === 'REFUND') {
      lines.push('', `💸 Cần hoàn lại cho khách: ${formatVnd(st.amount)}`);
      const acc = st.refundAccount;
      if (acc) {
        lines.push(`Tài khoản nhận: ${acc.bankName ?? MISSING} · ${acc.accountNumber ?? MISSING} · ${acc.accountHolder ?? MISSING}`);
      }
      lines.push('Sau khi chuyển khoản hoàn tiền, ghi nhận trong trang quản trị đơn hàng.');
    } else if (st?.type === 'EXTRA_PAYMENT') {
      lines.push('', `➕ Khách cần trả thêm: ${formatVnd(st.amount)}`);
      lines.push(
        st.method === 'BANK_TRANSFER'
          ? `Hình thức: chuyển khoản — nội dung CK: ${st.reference ?? MISSING}`
          : 'Hình thức: COD — thu thêm khi giao hàng (đã cập nhật số tiền COD).',
      );
    } else {
      lines.push('', 'Không phát sinh chênh lệch thanh toán.');
    }
  } else if (adj.rejectReason) {
    lines.push(`Lý do: ${truncate(adj.rejectReason, MAX_NOTE_LENGTH)}`);
    lines.push('', 'Đơn hàng giữ nguyên như trước khi điều chỉnh — vui lòng liên hệ khách.');
  } else {
    lines.push('', 'Đơn hàng giữ nguyên như trước khi điều chỉnh — vui lòng liên hệ khách.');
  }
  if (adminLink) lines.push('', 'Xem đơn hàng:', adminLink);

  const message = lines.join('\n');
  return message.length > maxLength ? `${message.slice(0, maxLength - 1)}…` : message;
}

/** Plain-text ADJUSTMENT_PAYMENT_REPORTED message — a customer claim, never a confirmation. */
export function formatAdjustmentPaymentReportedMessage(order: OrderMessageInput, options: OrderMessageOptions = {}): string {
  const maxLength = options.maxLength ?? ZALO_MESSAGE_MAX_LENGTH;
  const orderId = order._id ? order._id.toString() : '';
  const code = orderId ? orderDisplayCode(orderId) : MISSING;
  const st = order.adjustment?.settlement ?? {};
  const name = order.shippingInfo?.recipientName?.trim() || 'Khách hàng';
  const adminLink = buildAdminOrderUrl(options.adminUrl, orderId);

  const lines: string[] = ['💳 LUXE GLOW — KHÁCH BÁO ĐÃ CHUYỂN KHOẢN PHẦN THÊM', ''];
  lines.push(`${truncate(name, 80)} báo đã chuyển khoản phần chênh lệch của đơn ${code}`);
  const at = formatDateTime(st.customerReportedAt);
  if (at) lines.push(`Thời gian báo: ${at}`);
  lines.push(`Số tiền cần nhận: ${formatVnd(st.amount)}`);
  lines.push(`Nội dung chuyển khoản: ${st.reference || MISSING}`);
  lines.push('', '⚠️ Đây chỉ là thông báo của khách, CHƯA phải xác nhận đã nhận tiền.');
  lines.push('Sau khi kiểm tra tài khoản, bấm "Xác nhận đã nhận tiền" trong trang quản trị đơn hàng.');
  if (adminLink) lines.push('', 'Xem đơn hàng:', adminLink);

  const message = lines.join('\n');
  return message.length > maxLength ? `${message.slice(0, maxLength - 1)}…` : message;
}
