import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Optional,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types, PipelineStage } from 'mongoose';
import {
  Order,
  OrderDocument,
  OrderStatus,
  USER_CANCELLABLE_STATUSES,
  USER_CANCEL_REQUESTABLE_STATUSES,
  EInvoiceBuyerType,
  EInvoiceRequestStatus,
  OrderEInvoiceRequest,
  OrderPayment,
  PaymentAccountType,
  PaymentMethod,
  PaymentStatus,
  OrderAdjustmentStatus,
  AdjustmentSettlementType,
  AdjustmentSettlementStatus,
} from './schemas/order.schema';
import { OrderVersion, OrderVersionDocument } from './schemas/order-version.schema';
import { CUSTOMER_SPENDING_FIELDS } from './order-return-aggregation';
import {
  CreateOrderDto, UpdateOrderStatusDto, AdminCreateOrderDto, ShippingInfoDto, EInvoiceRequestDto,
} from './dto/order.dto';
import {
  computeOrderVat,
  EINVOICE_PENDING_BLOCKED_STATUSES,
  EINVOICE_REQUESTABLE_STATUSES,
  EINVOICE_VAT_RATE,
  OrderVatInput,
} from './einvoice-request.util';
import { computeShippingFee } from './shipping-fee.util';
import {
  genOrderAccessCode, genOrderAccessToken, isUsableAccessPhone, normalizeAccessPhone,
} from './order-public-access.util';
import { resolveUnitPrice } from '../products/product-variant-price.util';
import { ProductsService } from '../products/products.service';
import { CartService } from '../cart/cart.service';
import { AuditService } from '../audit/audit.service';
import { StaffRole } from '../auth/decorators/roles.decorator';
import { PromotionsService } from '../promotions/promotions.service';
import { UsersService } from '../users/users.service';
import { AddressConversionService } from '../locations/address-conversion.service';
import { OrderNotificationService } from '../zalo-bot/order-notification.service';
import { BankTransferService, PaymentInstructions, PAYMENT_REFERENCE_LENGTHS } from '../payments/bank-transfer.service';

/** One imported line item — already resolved to a catalog product by the caller
 * (e.g. ShopeeOrderSyncService); OrdersService just persists it as-is. */
export interface ExternalOrderItemInput {
  productId: string;
  productName: string;
  productImage: string;
  productSlug: string;
  quantity: number;
  unitPrice: number;
  subtotal: number;
  note?: string;
  color?: string;
  size?: string;
}

export interface ExternalOrderShippingInput {
  recipientName: string;
  phone: string;
  street: string;
  ward: string;
  district?: string;
  city: string;
  note?: string;
}

/** Input for importing/syncing one order from an external marketplace (e.g. Shopee's
 * Excel export). Dedup key is (channel, code) — see importExternalOrder(). */
export interface ImportExternalOrderInput {
  channel: string;
  code: string;
  packageCode?: string;
  items: ExternalOrderItemInput[];
  shippingInfo: ExternalOrderShippingInput;
  subtotal: number;
  shippingFee: number;
  discountAmount: number;
  total: number;
  status: OrderStatus;
  delivery?: { carrierName?: string; trackingCode?: string; trackingUrl?: string; estimatedDeliveryDate?: Date };
  /** Original marketplace order date — preserved as Order.createdAt on creation only. */
  orderDate?: Date;
  paidAmount?: number;
  buyer: {
    /** Marketplace's own buyer id (e.g. Shopee "Người Mua" username) — used to find/create
     * a guest account when `phone` is absent (masked by the source). */
    externalBuyerId: string;
    /** Only a real, unmasked phone number — never a masked display string. */
    phone?: string;
  };
  /** Set only on creation (never re-applied on update) — e.g. a one-time traceability note. */
  adminNoteOnCreate?: string;
  staffId: string;
}

@Injectable()
export class OrdersService {
  constructor(
    @InjectModel(Order.name) private readonly orderModel: Model<OrderDocument>,
    @InjectModel(OrderVersion.name)
    private readonly orderVersionModel: Model<OrderVersionDocument>,
    private readonly productsService: ProductsService,
    private readonly cartService: CartService,
    private readonly auditService: AuditService,
    private readonly promotionsService: PromotionsService,
    private readonly usersService: UsersService,
    private readonly addressConversionService: AddressConversionService,
    private readonly orderNotifications: OrderNotificationService,
    /** VietQR bank transfer (optional so COD-only setups / older specs construct without it). */
    @Optional() private readonly bankTransfer?: BankTransferService,
  ) {}

  /** Validates the selected color/size against the product's configured options
   * (if any) and resolves the image to snapshot for this order item. Also used by
   * OrderAdjustmentService. */
  resolveVariant(
    product: { colors: { name: string; images: string[] }[]; sizes: string[]; images: string[]; name: string },
    color?: string,
    size?: string,
  ): { color?: string; size?: string; image: string } {
    let matchedColor: { name: string; images: string[] } | undefined;
    if (product.colors?.length) {
      matchedColor = product.colors.find((c) => c.name === color);
      if (!matchedColor) {
        throw new BadRequestException(`Vui lòng chọn màu hợp lệ cho ${product.name}`);
      }
    }
    if (product.sizes?.length && !product.sizes.includes(size || '')) {
      throw new BadRequestException(`Vui lòng chọn size hợp lệ cho ${product.name}`);
    }
    const image = matchedColor?.images?.[0] || product.images[0] || '';
    return {
      ...(matchedColor ? { color: matchedColor.name } : {}),
      ...(product.sizes?.length ? { size } : {}),
      image,
    };
  }

  /** If shippingInfo carries an `oldAddress` selection, resolves it via
   * AddressConversionService and overwrites ward/city with the authoritative
   * result -- client-submitted ward/city are ignored in that case. */
  resolveShippingInfo(shippingInfo: CreateOrderDto['shippingInfo']) {
    if (!shippingInfo.oldAddress) return shippingInfo;
    const entry = this.addressConversionService.resolve(
      shippingInfo.oldAddress.districtCode,
      shippingInfo.oldAddress.wardCode,
    );
    return {
      ...shippingInfo,
      ward: entry.newWard,
      city: entry.newProvince,
      oldAddress: {
        province: entry.oldProvince,
        district: entry.oldDistrict,
        ward: entry.oldWard,
        districtCode: entry.districtCode,
        wardCode: entry.wardCode,
      },
    };
  }

  /** New PENDING e-invoice request + the VAT included in the order's price (informational — the
   * total doesn't change, see einvoice-request.util). */
  private buildEInvoiceRequest(
    order: OrderVatInput,
    dto: EInvoiceRequestDto,
    requestedByName?: string,
  ): OrderEInvoiceRequest {
    const { vatAmount } = computeOrderVat(order);
    const isCompany = dto.buyerType === EInvoiceBuyerType.COMPANY;
    return {
      status: EInvoiceRequestStatus.PENDING,
      buyerType: dto.buyerType,
      buyerName: dto.buyerName,
      ...(isCompany && dto.companyName ? { companyName: dto.companyName } : {}),
      ...(dto.taxCode ? { taxCode: dto.taxCode } : {}),
      address: dto.address,
      email: dto.email.toLowerCase(),
      ...(dto.phone ? { phone: dto.phone } : {}),
      vatRate: EINVOICE_VAT_RATE,
      vatAmount,
      requestedAt: new Date(),
      ...(requestedByName ? { requestedByName } : {}),
    };
  }

  /**
   * "Mua không cần đăng nhập": the order goes to a guest ("user tạm") keyed on the recipient
   * phone and gets its own "Link xem đơn" (secret link + phone + security code) — the guest has
   * no password, so that link is how they follow (and pay) the order. Coupons need an account:
   * per-customer limits would be bypassed by just typing another phone number.
   */
  async createAsGuest(dto: CreateOrderDto): Promise<OrderDocument> {
    if (dto.acceptTerms !== true) {
      throw new BadRequestException('Vui lòng đồng ý với Điều khoản dịch vụ và Chính sách bảo mật');
    }
    if (dto.couponCodes?.length) {
      throw new BadRequestException('Vui lòng đăng nhập để sử dụng mã giảm giá');
    }
    const guest = await this.usersService.findOrCreateCheckoutGuest(
      dto.shippingInfo.phone,
      dto.shippingInfo.recipientName,
    );
    if (guest.isBlocked) {
      throw new ForbiddenException('Không thể đặt hàng với số điện thoại này. Vui lòng liên hệ shop để được hỗ trợ');
    }
    return this.create(guest._id.toString(), dto, { guest: true });
  }

  async create(userId: string, dto: CreateOrderDto, opts: { guest?: boolean } = {}): Promise<OrderDocument> {
    const guest = opts.guest === true;
    // Validate and compute items
    const items = await Promise.all(
      dto.items.map(async (item) => {
        const product = await this.productsService.findById(item.productId, false);
        if (product.stock < item.quantity) {
          throw new BadRequestException(`Insufficient stock for ${product.name}`);
        }
        const variant = this.resolveVariant(product, item.color, item.size);
        // Giá theo phân loại: the selected color/size's own price, else the product price.
        const unitPrice = resolveUnitPrice(product, variant.color, variant.size);
        return {
          productId: new Types.ObjectId(item.productId),
          productName: product.name,
          productImage: variant.image,
          productSlug: product.slug,
          quantity: item.quantity,
          unitPrice,
          subtotal: unitPrice * item.quantity,
          ...(variant.color ? { color: variant.color } : {}),
          ...(variant.size ? { size: variant.size } : {}),
        };
      }),
    );

    const subtotal = items.reduce((sum, item) => sum + item.subtotal, 0);

    // Resolved first: the fee depends on the authoritative city (old addresses are converted).
    const shippingInfo = this.resolveShippingInfo(dto.shippingInfo);
    const baseShippingFee = computeShippingFee(shippingInfo.city);

    // Apply coupon codes (floor rule + free-shipping pricing enforced inside validateCoupons).
    // A free-shipping code lowers the charged shippingFee; the waived part is kept in shippingDiscount.
    let discountAmount = 0;
    let shippingDiscount = 0;
    let appliedCoupons: { code: string; name: string; discountAmount: number; kind: 'order' | 'shipping' }[] = [];
    if (dto.couponCodes?.length) {
      const validation = await this.promotionsService.validateCoupons(
        userId,
        {
          couponCodes: dto.couponCodes,
          orderTotal: subtotal,
          // Program conditions: product/category scope, item count, region, payment method.
          items: items.map((i) => ({ productId: i.productId.toString(), quantity: i.quantity, subtotal: i.subtotal })),
          city: shippingInfo.city,
          paymentMethod: dto.paymentMethod ?? PaymentMethod.COD,
        },
        { shippingFee: baseShippingFee },
      );
      discountAmount = validation.totalDiscount;
      shippingDiscount = Math.min(validation.shippingDiscount, baseShippingFee);
      appliedCoupons = validation.appliedCoupons;
    }
    const shippingFee = baseShippingFee - shippingDiscount;

    // VAT e-invoice requested at checkout: prices include VAT, the shop handles the request later.
    const einvoiceRequest = dto.einvoiceRequest
      ? this.buildEInvoiceRequest(
          { items, discountAmount, shippingFee },
          dto.einvoiceRequest,
          (guest ? undefined : (await this.usersService.findById(userId))?.name) || dto.shippingInfo.recipientName,
        )
      : undefined;
    const total = subtotal - discountAmount + shippingFee;

    // ORDER_CREATED (+ EINVOICE_REQUESTED) owner notification intent, persisted atomically with the order.
    const outboxEvents = [
      ...(this.orderNotifications.orderCreatedOutboxFields().pendingNotificationEvents ?? []),
      ...(einvoiceRequest ? this.orderNotifications.einvoiceRequestedOutboxEvents() : []),
    ];

    // Guest checkout: the "Link xem đơn" is opened with the recipient phone (validated VN mobile).
    const publicAccess = guest
      ? {
          placedAsGuest: true,
          publicAccessToken: genOrderAccessToken(),
          publicAccessCode: genOrderAccessCode(),
          publicAccessPhone: normalizeAccessPhone(shippingInfo.phone),
          publicAccessIssuedAt: new Date(),
        }
      : {};

    const paymentMethod = dto.paymentMethod ?? PaymentMethod.COD;
    const fields = {
      userId: new Types.ObjectId(userId),
      ...publicAccess,
      items,
      shippingInfo,
      subtotal,
      discountAmount,
      appliedCoupons,
      shippingFee,
      shippingDiscount,
      total,
      status: OrderStatus.PENDING,
      currentVersion: 1,
      paymentMethod,
      ...(dto.acceptTerms ? { termsAcceptedAt: new Date() } : {}),
      ...(dto.customerNote ? { customerNote: dto.customerNote } : {}),
      ...(einvoiceRequest ? { einvoiceRequest } : {}),
      ...(outboxEvents.length ? { pendingNotificationEvents: outboxEvents } : {}),
    };
    const order =
      paymentMethod === PaymentMethod.BANK_TRANSFER
        ? await this.createBankTransferOrder(fields, total, dto.paymentAccountType, !!einvoiceRequest)
        : await this.orderModel.create(fields);

    // Mark coupons as used
    if (appliedCoupons.length) {
      await this.promotionsService.markUsed(
        userId,
        appliedCoupons.map((c) => c.code),
      );
    }

    // Save initial version snapshot
    await this.saveVersion(order, userId, 'user', guest ? 'Order created (guest checkout)' : 'Order created');

    // Clear cart (a guest's cart only lives in the browser)
    if (!guest) await this.cartService.clearCart(userId);

    await this.auditService.log({
      actorId: userId,
      actorType: 'user',
      action: guest ? 'GUEST_CREATE_ORDER' : 'CREATE_ORDER',
      module: 'orders',
      targetId: order._id.toString(),
    });

    // Non-blocking: the worker sends asynchronously; a Zalo failure can't affect checkout.
    this.orderNotifications.kick();

    return order;
  }

  /** Bank-transfer checkout: the payment snapshot (bank account, server-computed amount, unique
   * transfer reference derived from the order id) is written in the same insert as the order.
   * A reference collision (unique index) is retried with a longer id suffix. */
  private async createBankTransferOrder(
    fields: Record<string, unknown>,
    total: number,
    accountType?: PaymentAccountType,
    /** E-invoice orders are paid into the Hộ kinh doanh account only. */
    businessOnly = false,
  ): Promise<OrderDocument> {
    if (!this.bankTransfer) {
      throw new BadRequestException('Phương thức chuyển khoản ngân hàng tạm thời không khả dụng — vui lòng chọn COD');
    }
    const _id = new Types.ObjectId();
    for (const [i, length] of PAYMENT_REFERENCE_LENGTHS.entries()) {
      const payment: OrderPayment = this.bankTransfer.buildInitialPayment(_id, total, length, accountType, { businessOnly });
      try {
        return await this.orderModel.create({ _id, ...fields, payment });
      } catch (err) {
        const e = err as { code?: number; keyPattern?: Record<string, unknown> };
        const referenceTaken = e.code === 11000 && !!e.keyPattern?.['payment.reference'];
        if (!referenceTaken || i === PAYMENT_REFERENCE_LENGTHS.length - 1) throw err;
      }
    }
    throw new BadRequestException('Không tạo được mã thanh toán, vui lòng thử lại');
  }

  async createForAdmin(staffId: string, dto: AdminCreateOrderDto): Promise<OrderDocument> {
    // Resolve target userId
    let targetUserId: string;
    let accountPhone: string | undefined;

    if (dto.userId) {
      const user = await this.usersService.findById(dto.userId);
      if (!user) throw new NotFoundException('User not found');
      targetUserId = dto.userId;
      accountPhone = user.phone;
    } else if (dto.guestInfo) {
      const { user } = await this.usersService.findOrCreateByPhone(
        dto.guestInfo.phone,
        dto.guestInfo.name,
      );
      targetUserId = user._id.toString();
      accountPhone = user.phone;
    } else {
      throw new BadRequestException('Provide either userId or guestInfo');
    }

    // Validate and compute items
    const items = await Promise.all(
      dto.items.map(async (item) => {
        const product = await this.productsService.findById(item.productId, false);
        if (product.stock < item.quantity) {
          throw new BadRequestException(`Không đủ hàng: ${product.name}`);
        }
        const variant = this.resolveVariant(product, item.color, item.size);
        // Giá theo phân loại: the selected color/size's own price, else the product price.
        const unitPrice = resolveUnitPrice(product, variant.color, variant.size);
        return {
          productId: new Types.ObjectId(item.productId),
          productName: product.name,
          productImage: variant.image,
          productSlug: product.slug,
          quantity: item.quantity,
          unitPrice,
          subtotal: unitPrice * item.quantity,
          ...(item.note ? { note: item.note } : {}),
          ...(variant.color ? { color: variant.color } : {}),
          ...(variant.size ? { size: variant.size } : {}),
        };
      }),
    );

    const subtotal = items.reduce((sum, item) => sum + item.subtotal, 0);

    // Apply admin direct discount (bypasses coupon system)
    let adminDiscountAmount = 0;
    let adminDirectDiscount: { type: 'AMOUNT' | 'PERCENT'; value: number; reason?: string; amount: number } | undefined;
    if (dto.adminDiscount) {
      const { type, value, reason } = dto.adminDiscount;
      if (type === 'PERCENT') {
        adminDiscountAmount = Math.round((subtotal * Math.min(value, 100)) / 100);
      } else {
        adminDiscountAmount = Math.min(value, subtotal);
      }
      adminDirectDiscount = { type, value, reason, amount: adminDiscountAmount };
    }

    const shippingFee = dto.shippingFee ?? 0;
    const total = subtotal - adminDiscountAmount + shippingFee;

    // "Link xem đơn": the customer may have no password (guest account), so every admin-created
    // order gets its own secret link + security code, opened with the account (or recipient) phone.
    const accessPhone = [accountPhone, dto.shippingInfo.phone].find(isUsableAccessPhone);
    const publicAccess = accessPhone
      ? {
          publicAccessToken: genOrderAccessToken(),
          publicAccessCode: genOrderAccessCode(),
          publicAccessPhone: normalizeAccessPhone(accessPhone),
          publicAccessIssuedAt: new Date(),
        }
      : {};

    const order = await this.orderModel.create({
      userId: new Types.ObjectId(targetUserId),
      items,
      shippingInfo: this.resolveShippingInfo(dto.shippingInfo),
      subtotal,
      discountAmount: adminDiscountAmount,
      appliedCoupons: [],
      shippingFee,
      total,
      ...(adminDirectDiscount ? { adminDirectDiscount } : {}),
      status: OrderStatus.PENDING,
      currentVersion: 1,
      createdByAdmin: true,
      createdByStaffId: staffId,
      ...publicAccess,
      ...(dto.customerNote ? { customerNote: dto.customerNote } : {}),
      ...(dto.adminNote ? { adminNote: dto.adminNote } : {}),
    });

    await this.saveVersion(order, staffId, 'staff', 'Order created by admin');

    await this.auditService.log({
      actorId: staffId,
      actorType: 'staff',
      action: 'ADMIN_CREATE_ORDER',
      module: 'orders',
      targetId: order._id.toString(),
    });

    return order;
  }

  async findByExternalRef(channel: string, code: string): Promise<OrderDocument | null> {
    return this.orderModel.findOne({ 'externalRef.channel': channel, 'externalRef.code': code }).exec();
  }

  /** Create-or-update entry point for marketplace order sync (e.g. Shopee's Excel
   * export). Dedup key is (channel, code): a re-uploaded row for an already-imported
   * order updates it in place instead of creating a duplicate. */
  async importExternalOrder(input: ImportExternalOrderInput): Promise<{ order: OrderDocument; created: boolean }> {
    const existing = await this.findByExternalRef(input.channel, input.code);
    if (existing) {
      return { order: await this.applyExternalOrderUpdate(existing, input), created: false };
    }
    return { order: await this.createExternalOrder(input), created: true };
  }

  private async createExternalOrder(input: ImportExternalOrderInput): Promise<OrderDocument> {
    const { user } = input.buyer.phone
      ? await this.usersService.findOrCreateByPhone(input.buyer.phone, input.shippingInfo.recipientName)
      : await this.usersService.findOrCreateByExternalBuyer(
          input.channel,
          input.buyer.externalBuyerId,
          input.shippingInfo.recipientName,
        );

    const order = await this.orderModel.create({
      userId: user._id,
      items: input.items.map((i) => ({
        productId: new Types.ObjectId(i.productId),
        productName: i.productName,
        productImage: i.productImage,
        productSlug: i.productSlug,
        quantity: i.quantity,
        unitPrice: i.unitPrice,
        subtotal: i.subtotal,
        ...(i.note ? { note: i.note } : {}),
        ...(i.color ? { color: i.color } : {}),
        ...(i.size ? { size: i.size } : {}),
      })),
      shippingInfo: {
        recipientName: input.shippingInfo.recipientName,
        phone: input.shippingInfo.phone,
        street: input.shippingInfo.street,
        ward: input.shippingInfo.ward,
        district: input.shippingInfo.district || '',
        city: input.shippingInfo.city,
        ...(input.shippingInfo.note ? { note: input.shippingInfo.note } : {}),
      },
      subtotal: input.subtotal,
      discountAmount: input.discountAmount,
      appliedCoupons: [],
      shippingFee: input.shippingFee,
      total: input.total,
      status: input.status,
      currentVersion: 1,
      createdByAdmin: true,
      createdByStaffId: input.staffId,
      externalRef: {
        channel: input.channel,
        code: input.code,
        ...(input.packageCode ? { packageCode: input.packageCode } : {}),
      },
      ...(input.paidAmount !== undefined ? { paidAmount: input.paidAmount } : {}),
      ...(input.adminNoteOnCreate ? { adminNote: input.adminNoteOnCreate } : {}),
      ...(input.delivery ? { delivery: input.delivery } : {}),
      ...(input.orderDate ? { createdAt: input.orderDate } : {}),
    });

    await this.saveVersion(order, input.staffId, 'staff', `Đơn hàng đồng bộ từ ${input.channel}`);

    await this.auditService.log({
      actorId: input.staffId,
      actorType: 'staff',
      action: 'IMPORT_EXTERNAL_ORDER',
      module: 'orders',
      targetId: order._id.toString(),
      afterData: order.toObject() as unknown as Record<string, unknown>,
    });

    return order;
  }

  /** Only overwrites a shipping field when the incoming value is a genuine improvement
   * (fills a blank, or replaces a masked value with an unmasked one) — never regresses
   * a good/manually-fixed value back to something worse on a later sync. */
  private isImprovedShippingValue(incoming: string, current: string): boolean {
    if (!incoming) return false;
    if (!current) return true;
    return current.includes('*') && !incoming.includes('*');
  }

  private async applyExternalOrderUpdate(
    order: OrderDocument,
    input: ImportExternalOrderInput,
  ): Promise<OrderDocument> {
    const before = order.toObject();

    order.status = input.status;
    if (input.delivery) order.delivery = { ...order.delivery, ...input.delivery } as any;
    if (input.paidAmount !== undefined) order.paidAmount = input.paidAmount;
    if (input.packageCode && order.externalRef) order.externalRef.packageCode = input.packageCode;

    const si = order.shippingInfo;
    const incoming = input.shippingInfo;
    if (this.isImprovedShippingValue(incoming.recipientName, si.recipientName)) si.recipientName = incoming.recipientName;
    if (this.isImprovedShippingValue(incoming.phone, si.phone)) si.phone = incoming.phone;
    if (this.isImprovedShippingValue(incoming.street, si.street)) si.street = incoming.street;
    if (this.isImprovedShippingValue(incoming.ward, si.ward)) si.ward = incoming.ward;
    if (incoming.city && this.isImprovedShippingValue(incoming.city, si.city)) si.city = incoming.city;

    order.currentVersion += 1;
    const updated = await order.save();

    await this.saveVersion(updated, input.staffId, 'staff', `Đồng bộ cập nhật từ ${input.channel}`);

    await this.auditService.log({
      actorId: input.staffId,
      actorType: 'staff',
      action: 'SYNC_UPDATE_EXTERNAL_ORDER',
      module: 'orders',
      targetId: updated._id.toString(),
      beforeData: before as unknown as Record<string, unknown>,
      afterData: updated.toObject() as unknown as Record<string, unknown>,
    });

    return updated;
  }

  /** Admin-only manual fix for recipient info (e.g. completing a Shopee-masked
   * address) — reuses the same DTO/validation as a normal order's shippingInfo. */
  async updateShippingInfo(orderId: string, dto: ShippingInfoDto, staffId: string): Promise<OrderDocument> {
    const order = await this.orderModel.findById(orderId).exec();
    if (!order) throw new NotFoundException('Order not found');

    const before = order.toObject();
    order.shippingInfo = this.resolveShippingInfo(dto) as any;
    order.currentVersion += 1;
    const updated = await order.save();

    await this.saveVersion(updated, staffId, 'staff', 'Cập nhật thông tin nhận hàng');

    await this.auditService.log({
      actorId: staffId,
      actorType: 'staff',
      action: 'UPDATE_ORDER_SHIPPING_INFO',
      module: 'orders',
      targetId: orderId,
      beforeData: before as unknown as Record<string, unknown>,
      afterData: updated.toObject() as unknown as Record<string, unknown>,
    });

    return updated;
  }

  async findByUser(
    userId: string,
    query: { page: number; limit: number; status?: OrderStatus; hasReturn?: boolean },
  ) {
    const page = Math.max(1, query.page);
    const limit = Math.min(50, Math.max(1, query.limit));
    const filter: Record<string, unknown> = { userId: new Types.ObjectId(userId) };
    if (query.status) filter.status = query.status;
    if (query.hasReturn) filter.returnRequest = { $exists: true };
    const [data, total] = await Promise.all([
      this.orderModel
        .find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .exec(),
      this.orderModel.countDocuments(filter).exec(),
    ]);
    return { data, total, page, limit };
  }

  async findByIdForUser(orderId: string, userId: string): Promise<OrderDocument> {
    const order = await this.orderModel.findById(orderId).exec();
    if (!order) throw new NotFoundException('Order not found');
    if (order.userId.toString() !== userId) throw new ForbiddenException('Access denied');
    return order;
  }

  /** VietQR payment instructions of the customer's own bank-transfer order. */
  async getPaymentForUser(orderId: string, userId: string): Promise<PaymentInstructions> {
    if (!Types.ObjectId.isValid(orderId)) throw new NotFoundException('Order not found');
    const order = await this.findByIdForUser(orderId, userId);
    if (!this.bankTransfer) throw new BadRequestException('Đơn hàng này không sử dụng phương thức chuyển khoản ngân hàng');
    return this.bankTransfer.getInstructions(order);
  }

  /** "Tôi đã chuyển khoản" — a customer CLAIM only: the payment stays unpaid until an admin
   * confirms it. The owner's Zalo Bot notification is queued in the same atomic update. */
  async reportPaymentByUser(
    orderId: string,
    userId: string,
    /** The QR tab the customer paid with (personal / Hộ kinh doanh). */
    accountType?: PaymentAccountType,
  ): Promise<PaymentInstructions & { alreadyReported: boolean }> {
    if (!Types.ObjectId.isValid(orderId)) throw new NotFoundException('Order not found');
    const before = await this.findByIdForUser(orderId, userId);
    if (!this.bankTransfer) throw new BadRequestException('Đơn hàng này không sử dụng phương thức chuyển khoản ngân hàng');
    const user = await this.usersService.findById(userId);
    const { order, reported } = await this.bankTransfer.reportTransfer(
      before,
      { userId, name: user?.name || before.shippingInfo?.recipientName },
      this.orderNotifications.paymentReportedOutboxEvents(),
      accountType,
    );
    if (reported) {
      await this.saveVersion(order, userId, 'user', 'Khách hàng báo đã chuyển khoản');
      await this.auditService.log({
        actorId: userId,
        actorType: 'user',
        action: 'USER_REPORT_BANK_TRANSFER',
        module: 'payments',
        targetId: orderId,
        afterData: { verificationStatus: order.payment?.verificationStatus, amount: order.payment?.amount },
      });
      // Non-blocking, same as checkout: a Zalo failure can't affect the report.
      this.orderNotifications.kick();
    }
    return { ...this.bankTransfer.toInstructions(order), alreadyReported: !reported };
  }

  /** Throws the right error for a user action on an order that the guarded update didn't match. */
  private async explainUserOrderMiss(orderId: string, userId: string): Promise<never> {
    const order = await this.findByIdForUser(orderId, userId);
    if (order.status === OrderStatus.CANCELLED) throw new BadRequestException('Đơn hàng đã được hủy');
    if (USER_CANCELLABLE_STATUSES.includes(order.status)) {
      throw new BadRequestException('Đơn hàng đang chờ xác nhận — bạn có thể hủy trực tiếp');
    }
    if (USER_CANCEL_REQUESTABLE_STATUSES.includes(order.status)) {
      if (order.cancelRequest) throw new BadRequestException('Bạn đã gửi yêu cầu hủy cho đơn hàng này');
      throw new BadRequestException('Đơn hàng đang được chuẩn bị — vui lòng gửi yêu cầu hủy');
    }
    throw new BadRequestException('Đơn hàng không thể hủy ở trạng thái hiện tại');
  }

  /** Customer cancels their own order — only while it still awaits confirmation. The status
   * guard is part of the update, so a concurrent admin confirmation can't be overwritten.
   * The owner's Zalo Bot notification is queued in the same atomic update. */
  async cancelByUser(orderId: string, userId: string, reason?: string): Promise<OrderDocument> {
    if (!Types.ObjectId.isValid(orderId)) throw new NotFoundException('Order not found');
    const before = await this.findByIdForUser(orderId, userId);
    const user = await this.usersService.findById(userId);

    const outboxEvents = this.orderNotifications.customerCancelledOutboxEvents();
    const updated = await this.orderModel
      .findOneAndUpdate(
        { _id: before._id, userId: before.userId, status: { $in: USER_CANCELLABLE_STATUSES } },
        {
          $set: {
            status: OrderStatus.CANCELLED,
            cancelReason: reason?.trim() || 'Khách hàng tự hủy đơn',
            customerCancel: {
              cancelledAt: new Date(),
              cancelledByName: user?.name || before.shippingInfo?.recipientName,
            },
          },
          $inc: { currentVersion: 1 },
          ...(outboxEvents.length ? { $addToSet: { pendingNotificationEvents: { $each: outboxEvents } } } : {}),
        },
        { new: true },
      )
      .exec();
    if (!updated) return this.explainUserOrderMiss(orderId, userId);

    await this.saveVersion(updated, userId, 'user', 'Khách hàng hủy đơn');
    await this.auditService.log({
      actorId: userId,
      actorType: 'user',
      action: 'USER_CANCEL_ORDER',
      module: 'orders',
      targetId: orderId,
      beforeData: { status: before.status },
      afterData: { status: updated.status, cancelReason: updated.cancelReason },
    });

    // Non-blocking, same as checkout: a Zalo failure can't affect the cancellation.
    this.orderNotifications.kick();
    return updated;
  }

  /** Customer asks the shop to cancel a PROCESSING order (one request per order).
   * The owner's Zalo Bot notification is queued in the same atomic update. */
  async requestCancelByUser(orderId: string, userId: string, reason?: string): Promise<OrderDocument> {
    if (!Types.ObjectId.isValid(orderId)) throw new NotFoundException('Order not found');
    const before = await this.findByIdForUser(orderId, userId);
    const user = await this.usersService.findById(userId);

    const outboxEvents = this.orderNotifications.cancelRequestedOutboxEvents();
    const updated = await this.orderModel
      .findOneAndUpdate(
        {
          _id: before._id,
          userId: before.userId,
          status: { $in: USER_CANCEL_REQUESTABLE_STATUSES },
          cancelRequest: { $exists: false },
        },
        {
          $set: {
            cancelRequest: {
              requestedAt: new Date(),
              ...(reason?.trim() ? { reason: reason.trim() } : {}),
              requestedByName: user?.name || before.shippingInfo?.recipientName,
            },
          },
          $inc: { currentVersion: 1 },
          ...(outboxEvents.length ? { $addToSet: { pendingNotificationEvents: { $each: outboxEvents } } } : {}),
        },
        { new: true },
      )
      .exec();
    if (!updated) return this.explainUserOrderMiss(orderId, userId);

    await this.saveVersion(updated, userId, 'user', 'Khách hàng yêu cầu hủy đơn');
    await this.auditService.log({
      actorId: userId,
      actorType: 'user',
      action: 'USER_REQUEST_CANCEL_ORDER',
      module: 'orders',
      targetId: orderId,
      afterData: { status: updated.status, reason: updated.cancelRequest?.reason },
    });

    // Non-blocking, same as checkout: a Zalo failure can't affect the request.
    this.orderNotifications.kick();
    return updated;
  }

  /** Customer asks for a VAT e-invoice on an order that wasn't placed with one (one request per
   * order, any order that isn't cancelled). The total doesn't change; the owner's Zalo Bot
   * notification is queued in the same atomic update. */
  async requestEInvoiceByUser(orderId: string, userId: string, dto: EInvoiceRequestDto): Promise<OrderDocument> {
    if (!Types.ObjectId.isValid(orderId)) throw new NotFoundException('Order not found');
    const before = await this.findByIdForUser(orderId, userId);
    if (before.externalRef) {
      throw new BadRequestException('Đơn hàng đặt qua sàn — vui lòng yêu cầu hoá đơn trên sàn thương mại điện tử');
    }
    const user = await this.usersService.findById(userId);
    const request = this.buildEInvoiceRequest(before, dto, user?.name || before.shippingInfo?.recipientName);

    const outboxEvents = this.orderNotifications.einvoiceRequestedOutboxEvents();
    const updated = await this.orderModel
      .findOneAndUpdate(
        {
          _id: before._id,
          userId: before.userId,
          status: { $in: EINVOICE_REQUESTABLE_STATUSES },
          einvoiceRequest: { $exists: false },
          externalRef: { $exists: false },
          // The VAT was computed from this snapshot — refuse if the order changed meanwhile.
          total: before.total,
        },
        {
          $set: { einvoiceRequest: request },
          $inc: { currentVersion: 1 },
          ...(outboxEvents.length ? { $addToSet: { pendingNotificationEvents: { $each: outboxEvents } } } : {}),
        },
        { new: true },
      )
      .exec();
    if (!updated) {
      const current = await this.findByIdForUser(orderId, userId);
      if (current.einvoiceRequest) throw new BadRequestException('Bạn đã gửi yêu cầu xuất hoá đơn cho đơn hàng này');
      if (!EINVOICE_REQUESTABLE_STATUSES.includes(current.status)) {
        throw new BadRequestException('Không thể yêu cầu xuất hoá đơn cho đơn hàng đã hủy');
      }
      throw new BadRequestException('Đơn hàng vừa được cập nhật, vui lòng thử lại');
    }

    await this.saveVersion(updated, userId, 'user', 'Khách hàng yêu cầu xuất hoá đơn điện tử');
    await this.auditService.log({
      actorId: userId,
      actorType: 'user',
      action: 'USER_REQUEST_EINVOICE',
      module: 'orders',
      targetId: orderId,
      afterData: { total: updated.total, vatIncluded: request.vatAmount, buyerType: request.buyerType },
    });

    // The invoice is issued by the Hộ kinh doanh → an unpaid, not-yet-reported transfer moves to
    // that account (no-op for COD, paid / reported orders, or when it isn't configured).
    const result = this.bankTransfer
      ? await this.bankTransfer.switchAccount(updated, PaymentAccountType.BUSINESS, 'Khách yêu cầu hoá đơn điện tử')
      : updated;

    // Non-blocking, same as checkout: a Zalo failure can't affect the request.
    this.orderNotifications.kick();
    return result;
  }

  /** Shop accepts the customer's e-invoice request — the invoice is issued (and emailed) once the
   * order is paid. */
  async approveEInvoiceRequest(orderId: string, staffId: string): Promise<OrderDocument> {
    if (!Types.ObjectId.isValid(orderId)) throw new NotFoundException('Order not found');
    const updated = await this.orderModel
      .findOneAndUpdate(
        {
          _id: new Types.ObjectId(orderId),
          'einvoiceRequest.status': EInvoiceRequestStatus.PENDING,
          status: { $ne: OrderStatus.CANCELLED },
        },
        {
          $set: {
            'einvoiceRequest.status': EInvoiceRequestStatus.APPROVED,
            'einvoiceRequest.decidedAt': new Date(),
            'einvoiceRequest.decidedBy': staffId,
          },
          $inc: { currentVersion: 1 },
        },
        { new: true },
      )
      .exec();
    if (!updated) return this.explainEInvoiceDecisionMiss(orderId);

    await this.saveVersion(updated, staffId, 'staff', 'Chấp nhận yêu cầu xuất hoá đơn điện tử');
    await this.auditService.log({
      actorId: staffId,
      actorType: 'staff',
      action: 'APPROVE_EINVOICE_REQUEST',
      module: 'orders',
      targetId: orderId,
      afterData: { vatAmount: updated.vatAmount, total: updated.total },
    });
    return updated;
  }

  /** Shop declines the request. Older requests added the VAT on top (Order.vatAmount) — that is
   * taken back out of the total; current ones leave the total as is. */
  async rejectEInvoiceRequest(orderId: string, staffId: string, reason: string): Promise<OrderDocument> {
    if (!Types.ObjectId.isValid(orderId)) throw new NotFoundException('Order not found');
    const before = await this.orderModel.findById(orderId).exec();
    if (!before) throw new NotFoundException('Order not found');
    const vatAmount = before.vatAmount ?? 0;

    const updated = await this.orderModel
      .findOneAndUpdate(
        {
          _id: before._id,
          'einvoiceRequest.status': EInvoiceRequestStatus.PENDING,
          vatAmount,
        },
        {
          $set: {
            'einvoiceRequest.status': EInvoiceRequestStatus.REJECTED,
            'einvoiceRequest.decidedAt': new Date(),
            'einvoiceRequest.decidedBy': staffId,
            'einvoiceRequest.rejectReason': reason,
            vatAmount: 0,
          },
          $inc: { total: -vatAmount, currentVersion: 1 },
        },
        { new: true },
      )
      .exec();
    if (!updated) return this.explainEInvoiceDecisionMiss(orderId);

    await this.saveVersion(updated, staffId, 'staff', `Từ chối yêu cầu xuất hoá đơn điện tử: ${reason}`);
    await this.auditService.log({
      actorId: staffId,
      actorType: 'staff',
      action: 'REJECT_EINVOICE_REQUEST',
      module: 'orders',
      targetId: orderId,
      beforeData: { total: before.total, vatAmount },
      afterData: { total: updated.total, vatAmount: 0, reason },
    });
    return updated;
  }

  private async explainEInvoiceDecisionMiss(orderId: string): Promise<never> {
    const order = await this.orderModel.findById(orderId).exec();
    if (!order) throw new NotFoundException('Order not found');
    if (!order.einvoiceRequest) throw new BadRequestException('Đơn hàng không có yêu cầu xuất hoá đơn');
    if (order.einvoiceRequest.status !== EInvoiceRequestStatus.PENDING) {
      throw new BadRequestException('Yêu cầu xuất hoá đơn đã được xử lý');
    }
    if (order.status === OrderStatus.CANCELLED) throw new BadRequestException('Đơn hàng đã bị hủy');
    throw new BadRequestException('Đơn hàng vừa được cập nhật, vui lòng thử lại');
  }

  async getUserStats(userId: string): Promise<{
    totalOrders: number; deliveredOrders: number; totalSpent: number; totalDiscount: number;
  }> {
    const uid = new Types.ObjectId(userId);
    const [allResult, deliveredResult] = await Promise.all([
      this.orderModel.countDocuments({ userId: uid, isDeleted: { $ne: true } }),
      this.orderModel.aggregate([
        { $match: { userId: uid, status: OrderStatus.DELIVERED, isDeleted: { $ne: true } } },
        { $group: { _id: null, count: { $sum: 1 }, ...CUSTOMER_SPENDING_FIELDS } },
      ]),
    ]);
    return {
      totalOrders: allResult,
      deliveredOrders: deliveredResult[0]?.count ?? 0,
      totalSpent: deliveredResult[0]?.totalSpent ?? 0,
      totalDiscount: deliveredResult[0]?.totalDiscount ?? 0,
    };
  }

  async findAllAdmin(query: {
    page: number;
    limit: number;
    status?: OrderStatus;
    userId?: string;
    search?: string;
    einvoiceRequestStatus?: EInvoiceRequestStatus;
  }) {
    const { page, limit, status, userId, search, einvoiceRequestStatus } = query;

    if (search) {
      // Escape special regex chars to prevent ReDoS
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

      const baseMatch: Record<string, unknown> = { isDeleted: { $ne: true } };
      if (status) baseMatch.status = status;
      if (userId) baseMatch.userId = new Types.ObjectId(userId);
      if (einvoiceRequestStatus) baseMatch['einvoiceRequest.status'] = einvoiceRequestStatus;

      const pipeline: PipelineStage[] = [
        { $match: baseMatch },
        { $lookup: { from: 'users', localField: 'userId', foreignField: '_id', as: '_user' } },
        { $unwind: { path: '$_user', preserveNullAndEmptyArrays: true } },
        {
          $match: {
            $or: [
              { $expr: { $regexMatch: { input: { $toString: '$_id' }, regex: escaped, options: 'i' } } },
              { 'payment.reference': { $regex: escaped, $options: 'i' } },
              { '_user.name': { $regex: escaped, $options: 'i' } },
              { '_user.email': { $regex: escaped, $options: 'i' } },
            ],
          },
        },
      ];

      const [countResult, rows] = await Promise.all([
        this.orderModel.aggregate([...pipeline, { $count: 'total' }]),
        this.orderModel.aggregate([
          ...pipeline,
          { $sort: { createdAt: -1 } },
          { $skip: (page - 1) * limit },
          { $limit: limit },
          { $addFields: { userId: '$_user' } },
          // Aggregation skips schema `select: false` and the toJSON transform — drop secrets here.
          {
            $project: {
              _user: 0,
              publicAccessCode: 0,
              publicAccessAttempts: 0,
              publicAccessLockedUntil: 0,
              pendingNotificationEvents: 0,
            },
          },
        ]),
      ]);

      return { data: rows, total: countResult[0]?.total ?? 0, page, limit };
    }

    // Explicit: the schema's soft-delete hook covers find() but not countDocuments()/aggregate().
    const filter: Record<string, unknown> = { isDeleted: { $ne: true } };
    if (status) filter.status = status;
    if (userId) filter.userId = new Types.ObjectId(userId);
    if (einvoiceRequestStatus) filter['einvoiceRequest.status'] = einvoiceRequestStatus;

    const [data, total] = await Promise.all([
      this.orderModel
        .find(filter)
        .populate('userId', 'name email phone')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .exec(),
      this.orderModel.countDocuments(filter).exec(),
    ]);
    return { data, total, page, limit };
  }

  async updateStatus(
    orderId: string,
    dto: UpdateOrderStatusDto,
    staffId: string,
    staffRole: StaffRole,
  ): Promise<OrderDocument> {
    const order = await this.orderModel.findById(orderId).exec();
    if (!order) throw new NotFoundException('Order not found');

    const before = order.toObject();

    // CS can only update status (not cancel)
    if (staffRole === StaffRole.CS && dto.status === OrderStatus.CANCELLED) {
      throw new ForbiddenException('CS cannot cancel orders');
    }

    // Older requests added the VAT on top, so the amount to collect depends on the decision.
    if (
      (order.vatAmount ?? 0) > 0 &&
      order.einvoiceRequest?.status === EInvoiceRequestStatus.PENDING &&
      EINVOICE_PENDING_BLOCKED_STATUSES.includes(dto.status) &&
      order.status !== dto.status
    ) {
      throw new BadRequestException(
        'Đơn có yêu cầu xuất hoá đơn điện tử chưa xử lý — vui lòng chấp nhận hoặc từ chối trước khi giao hàng',
      );
    }

    // A bank-transfer order is marked paid only through "Xác nhận đã thanh toán" (payment
    // confirmation service + audit) — not by editing the paid amount here.
    if (
      dto.paidAmount !== undefined &&
      dto.paidAmount !== order.paidAmount &&
      order.paymentMethod === PaymentMethod.BANK_TRANSFER &&
      order.payment?.status === PaymentStatus.PENDING_PAYMENT
    ) {
      throw new BadRequestException(
        'Đơn chuyển khoản chưa được xác nhận thanh toán — vui lòng dùng "Xác nhận đã thanh toán" thay vì sửa số tiền đã trả',
      );
    }

    // A pending adjustment proposal decides what goes in the parcel and what the customer pays.
    if (
      order.adjustment?.status === OrderAdjustmentStatus.PROPOSED &&
      [OrderStatus.SHIPPED, OrderStatus.DELIVERED].includes(dto.status) &&
      order.status !== dto.status
    ) {
      throw new BadRequestException(
        'Đơn đang chờ khách xác nhận điều chỉnh — vui lòng chờ khách phản hồi hoặc thu hồi đề xuất trước khi giao hàng',
      );
    }
    // A cancelled order can't be adjusted any more — the proposal goes with it.
    if (dto.status === OrderStatus.CANCELLED && order.adjustment?.status === OrderAdjustmentStatus.PROPOSED) {
      order.adjustment.status = OrderAdjustmentStatus.WITHDRAWN;
      order.adjustment.withdrawnAt = new Date();
      order.adjustment.withdrawnBy = staffId;
      order.adjustment.withdrawReason = 'Đơn hàng đã bị hủy';
    }
    // The rest of an accepted adjustment paid by COD is collected with the delivery.
    const settlement = order.adjustment?.settlement;
    if (
      dto.status === OrderStatus.DELIVERED &&
      order.status !== OrderStatus.DELIVERED &&
      settlement?.type === AdjustmentSettlementType.EXTRA_PAYMENT &&
      settlement.method === PaymentMethod.COD &&
      settlement.status !== AdjustmentSettlementStatus.COMPLETED
    ) {
      settlement.status = AdjustmentSettlementStatus.COMPLETED;
      settlement.completedAt = new Date();
      settlement.completedBy = 'system';
      settlement.completedByName = 'Thu COD khi giao hàng';
      order.paidAmount = Math.max(dto.paidAmount ?? order.paidAmount ?? 0, order.total);
      dto = { ...dto, paidAmount: order.paidAmount };
    }

    order.status = dto.status;
    // Starts the customer's return window — kept from the first delivery only.
    if (dto.status === OrderStatus.DELIVERED && !order.deliveredAt) order.deliveredAt = new Date();
    if (dto.csNote) order.csNote = dto.csNote;
    if (dto.cancelReason) order.cancelReason = dto.cancelReason;
    if (dto.delivery !== undefined) order.delivery = dto.delivery as any;
    if (dto.paidAmount !== undefined) order.paidAmount = dto.paidAmount;
    order.currentVersion += 1;

    const updated = await order.save();

    // Save version snapshot
    await this.saveVersion(updated, staffId, 'staff', `Status changed to ${dto.status}`);

    await this.auditService.log({
      actorId: staffId,
      actorType: 'staff',
      action: 'UPDATE_ORDER_STATUS',
      module: 'orders',
      targetId: orderId,
      beforeData: before as unknown as Record<string, unknown>,
      afterData: updated.toObject() as unknown as Record<string, unknown>,
    });

    return updated;
  }

  async getOrderVersions(orderId: string) {
    return this.orderVersionModel
      .find({ orderId: new Types.ObjectId(orderId) })
      .sort({ versionNumber: -1 })
      .exec();
  }

  private async saveVersion(
    order: OrderDocument,
    changedBy: string,
    changedByType: 'user' | 'staff',
    changeNote?: string,
  ) {
    // A freshly created doc still holds its access secrets in memory — never copy them into history.
    const { publicAccessCode: _c, publicAccessAttempts: _a, publicAccessLockedUntil: _l, ...snapshot } =
      order.toObject() as Order & Record<string, unknown>;
    await this.orderVersionModel.create({
      orderId: order._id,
      versionNumber: order.currentVersion,
      snapshot,
      changedBy,
      changedByType,
      changeNote,
    });
  }

  async softDelete(orderId: string, staffId: string): Promise<void> {
    const order = await this.orderModel.findById(orderId).exec();
    if (!order) throw new NotFoundException('Order not found');
    order.isDeleted = true;
    order.deletedAt = new Date();
    order.deletedBy = staffId;
    await order.save();
  }
}
