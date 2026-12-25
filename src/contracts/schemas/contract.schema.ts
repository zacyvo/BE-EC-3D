import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type ContractDocument = Contract & Document;

export enum ContractStatus {
  NEW     = 'NEW',      // Mới tạo — chờ khách điền thông tin
  REVIEW  = 'REVIEW',   // Khách đã submit — admin đang review
  DRAFT   = 'DRAFT',    // Bản nháp — khách xem lại qua link cũ
  FINAL   = 'FINAL',    // Bản chính thức — khoá chỉnh sửa
  SUCCESS = 'SUCCESS',  // Hoàn tất — đã ghi nhận tài chính
  CLOSED  = 'CLOSED',   // Đã hủy hợp đồng
}

/** Nguồn nội dung hợp đồng */
export enum ContractSource {
  TEMPLATE = 'TEMPLATE', // Sinh từ template hợp đồng có sẵn của hệ thống
  IMPORTED = 'IMPORTED', // Admin import file PDF soạn ngoài hệ thống
}

/** Mẫu văn bản dùng để dựng hợp đồng source = TEMPLATE */
export enum ContractTemplate {
  DEFAULT         = 'DEFAULT',         // HĐ thiết kế & sản xuất in 3D — 15 Điều, thanh toán 3 đợt
  JOYLOVE_ADVANCE = 'JOYLOVE_ADVANCE', // HĐ dự án JOYLOVE — 15 Điều + Phụ lục 01/02, thanh toán 2 đợt
}

/** Điều 3.3 — bộ thông tin thanh toán admin chọn khi tạo/sửa hợp đồng */
export enum PaymentInfoType {
  COMPANY    = 'COMPANY',    // Công ty — HO KINH DOANH LUXE GLOW
  INDIVIDUAL = 'INDIVIDUAL', // Cá nhân — QUACH PHUONG THANH TRUC
}

/** Loại chủ thể Bên A (khách hàng) — quyết định nhãn giấy tờ in trên hợp đồng: Công ty → Mã số thuế, Cá nhân → CCCD */
export enum PartyAType {
  COMPANY    = 'COMPANY',
  INDIVIDUAL = 'INDIVIDUAL',
}

@Schema({ _id: false })
export class ContractItem {
  @Prop({ required: true }) productId: string;
  @Prop({ required: true, trim: true }) productCode: string; // last 6 chars of _id
  @Prop({ required: true, trim: true }) productName: string;
  @Prop({ required: true, min: 1 }) quantity: number;
  @Prop({ required: true, min: 0 }) unitPrice: number;
  @Prop({ required: true, min: 0 }) subtotal: number;
  /** Giá vốn tại thời điểm tạo — dùng khi ghi nhận tài chính, không trả về phía user */
  @Prop({ required: true, min: 0, default: 0 }) costPrice: number;
}

export const ContractItemSchema = SchemaFactory.createForClass(ContractItem);

@Schema({ _id: false })
export class ContractParty {
  @Prop({ trim: true, default: '' }) name: string;
  @Prop({ trim: true, default: '' }) address: string;
  @Prop({ trim: true, default: '' }) representative: string;
  @Prop({ trim: true, default: '' }) position: string;
  @Prop({ trim: true, default: '' }) phone: string;
  @Prop({ trim: true, default: '' }) email: string;
  /** Mã số thuế / CCCD */
  @Prop({ trim: true, default: '' }) taxCode: string;
}

export const ContractPartySchema = SchemaFactory.createForClass(ContractParty);

@Schema({ _id: false })
export class ContractStatusHistory {
  @Prop({ required: true }) from: string;
  @Prop({ required: true }) to: string;
  @Prop({ required: true }) at: Date;
  @Prop({ required: true, enum: ['staff', 'user'] }) byType: string;
  @Prop({ default: '' }) byId: string;
  @Prop({ trim: true, default: '' }) note: string;
}

export const ContractStatusHistorySchema = SchemaFactory.createForClass(ContractStatusHistory);

/** Dấu vết "Admin Force Success" — admin hoàn tất hợp đồng khi còn thiếu chữ ký Bên A / Bên B */
@Schema({ _id: false })
export class ContractForceSuccess {
  @Prop({ required: true }) at: Date;
  @Prop({ required: true }) byId: string;
  @Prop({ trim: true, default: '' }) byName: string;
  @Prop({ required: true, trim: true }) reason: string;
  /** Các chữ ký còn thiếu tại thời điểm force, VD: ["Bên A", "Phụ lục 01 – Bên B"] */
  @Prop({ type: [String], default: [] }) missingSignatures: string[];
}

export const ContractForceSuccessSchema = SchemaFactory.createForClass(ContractForceSuccess);

@Schema({ _id: false })
export class PaymentInstallment {
  /** % giá trị hợp đồng của đợt này */
  @Prop({ required: true, min: 0, max: 100 }) percent: number;
  /** Mốc thanh toán, VD: "ngay khi ký hợp đồng" */
  @Prop({ required: true, trim: true }) timing: string;
}

export const PaymentInstallmentSchema = SchemaFactory.createForClass(PaymentInstallment);

// ── Ký số (PAdES) — xem backend/src/document-signing/ ───────────────────────

export enum SignatureMode {
  PKI = 'PKI', // chữ ký số thật (USB token), ký ngoài hệ thống rồi upload
  SIMPLE = 'SIMPLE', // chữ ký điện tử đơn giản (vẽ tay / nhập tên) — không phải PKI thật
  PAPER = 'PAPER', // ký ngoài hệ thống, ghi nhận theo bản hợp đồng đã ký tải lên (Contract.signedCopy)
}

/** Cách tạo ảnh chữ ký điện tử đơn giản */
export enum SimpleSignatureMethod {
  DRAWN = 'DRAWN', // khách vẽ bằng chuột / ngón tay
  TYPED = 'TYPED', // khách nhập tên, hệ thống chuyển thành chữ viết tay
}

/** Cách Bên B ký: ký ngoài hệ thống rồi upload, hay ký trực tiếp trên hệ thống bằng file chứng thư */
export enum PartySignMethod {
  EXTERNAL_UPLOAD = 'EXTERNAL_UPLOAD', // ký bằng phần mềm/USB token ngoài hệ thống rồi tải file lên
  SYSTEM_UPLOADED_CERT = 'SYSTEM_UPLOADED_CERT', // ký trên hệ thống, chứng thư .p12 tải lên lúc ký
  SYSTEM_SERVER_CERT = 'SYSTEM_SERVER_CERT', // ký trên hệ thống, chứng thư cấu hình trên server
  PAPER_COPY = 'PAPER_COPY', // ký ngoài hệ thống, ghi nhận theo bản hợp đồng đã ký tải lên (Contract.signedCopy)
}

export enum PartySignatureStatus {
  PENDING = 'PENDING',
  UPLOADED = 'UPLOADED',
  VERIFIED = 'VERIFIED',
  REJECTED = 'REJECTED',
}

@Schema({ _id: false })
export class PartyBSignature {
  @Prop({ default: PartySignatureStatus.PENDING, enum: Object.values(PartySignatureStatus) })
  status: PartySignatureStatus;
  @Prop() signedPdfUrl?: string;
  @Prop() signedPdfPublicId?: string;
  @Prop({ trim: true, default: '' }) signerCertCN: string;
  @Prop({ trim: true, default: '' }) signerCertSerial: string;
  @Prop({ trim: true, default: '' }) signerCertIssuer: string;
  @Prop() certNotBefore?: Date;
  @Prop() certNotAfter?: Date;
  /** Thời điểm ký theo CMS signed attributes — không phải thời điểm upload */
  @Prop() signingTime?: Date;
  @Prop() uploadedAt?: Date;
  @Prop() verifiedAt?: Date;
  /** Luôn false ở MVP — chưa xác minh chuỗi CA gốc, xem document-signing/pades/pades.types.ts */
  @Prop({ default: false }) chainValidated: boolean;
  @Prop({ trim: true, default: '' }) rejectReason: string;
  @Prop({ trim: true, default: '' }) uploadedBy: string;
  /** Hợp đồng ký trước khi có field này coi như EXTERNAL_UPLOAD */
  @Prop({ enum: Object.values(PartySignMethod) }) signMethod?: PartySignMethod;
  /** Khách ký trước → signedPdfUrl của Bên B đã chứa sẵn chữ ký của khách (bản mới nhất) */
  @Prop({ default: false }) includesPartyA: boolean;
}

export const PartyBSignatureSchema = SchemaFactory.createForClass(PartyBSignature);

@Schema({ _id: false })
export class SimpleSignatureRecord {
  @Prop({ required: true }) canvasImageUrl: string;
  /** Bản ghi trước khi có field này đều là chữ ký vẽ tay */
  @Prop({ enum: Object.values(SimpleSignatureMethod), default: SimpleSignatureMethod.DRAWN })
  method: SimpleSignatureMethod;
  @Prop({ required: true, trim: true }) confirmedName: string;
  @Prop({ required: true }) ipAddress: string;
  @Prop({ required: true }) userAgent: string;
  @Prop({ required: true }) confirmedAt: Date;
  /** sha256(canvasImageUrl + confirmedName + contractId + confirmedAt) — chống sửa bản ghi này */
  @Prop({ required: true }) integrityHash: string;
}

export const SimpleSignatureRecordSchema = SchemaFactory.createForClass(SimpleSignatureRecord);

@Schema({ _id: false })
export class PartyASignature {
  @Prop({ default: PartySignatureStatus.PENDING, enum: Object.values(PartySignatureStatus) })
  status: PartySignatureStatus;
  @Prop({ enum: Object.values(SignatureMode) }) mode?: SignatureMode;

  /** PKI: file khách đã ký số. SIMPLE: file đã chèn ảnh chữ ký — chỉ có khi khách ký trước Bên B */
  @Prop() signedPdfUrl?: string;
  @Prop() signedPdfPublicId?: string;
  @Prop({ trim: true, default: '' }) signerCertCN: string;
  @Prop({ trim: true, default: '' }) signerCertSerial: string;
  @Prop({ trim: true, default: '' }) signerCertIssuer: string;
  @Prop() certNotBefore?: Date;
  @Prop() certNotAfter?: Date;
  @Prop() signingTime?: Date;
  @Prop({ default: false }) chainValidated: boolean;

  // Mode SIMPLE
  @Prop({ type: SimpleSignatureRecordSchema }) simpleSignature?: SimpleSignatureRecord;

  @Prop() uploadedAt?: Date;
  @Prop() verifiedAt?: Date;
  @Prop({ trim: true, default: '' }) rejectReason: string;
}

export const PartyASignatureSchema = SchemaFactory.createForClass(PartyASignature);

/** Thông tin file PDF hợp đồng do admin import — file lưu tại Contract.unsignedPdfUrl */
@Schema({ _id: false })
export class ImportedDocument {
  @Prop({ required: true, trim: true }) originalFileName: string;
  @Prop({ required: true, min: 0 }) fileSize: number;
  @Prop({ required: true, min: 1 }) pageCount: number;
  /** false với bản scan — khi đó tamper-check không fallback so khớp văn bản được (xem TamperCheckService) */
  @Prop({ default: true }) hasTextLayer: boolean;
  /** sha256 của file gốc — đối chiếu toàn vẹn khi cần */
  @Prop({ required: true }) sha256: string;
  @Prop({ required: true }) uploadedAt: Date;
  @Prop({ trim: true, default: '' }) uploadedBy: string;
}

export const ImportedDocumentSchema = SchemaFactory.createForClass(ImportedDocument);

// ── Bản hợp đồng đã ký tải lên (bản giấy scan / ký ngoài hệ thống) ────────────

/** File PDF hợp đồng đã có chữ ký hai bên — hệ thống không xác thực chữ ký, admin chịu trách nhiệm kiểm tra */
@Schema({ _id: false })
export class SignedCopy {
  @Prop({ required: true }) url: string;
  @Prop({ required: true }) publicId: string;
  @Prop({ required: true, trim: true }) originalFileName: string;
  @Prop({ required: true, min: 0 }) fileSize: number;
  @Prop({ required: true, min: 1 }) pageCount: number;
  @Prop({ required: true }) sha256: string;
  @Prop({ required: true }) uploadedAt: Date;
  @Prop({ required: true, enum: ['staff', 'user'] }) uploadedByType: string;
  @Prop({ default: '' }) uploadedBy: string;
  /** Admin xác nhận file có đủ chữ ký hai bên */
  @Prop() confirmedAt?: Date;
  @Prop({ default: '' }) confirmedBy: string;
}

export const SignedCopySchema = SchemaFactory.createForClass(SignedCopy);

export enum SignedCopyReviewStatus {
  PENDING = 'PENDING', // khách vừa gửi — chờ admin kiểm tra
  ACCEPTED = 'ACCEPTED', // admin xác nhận → trở thành Contract.signedCopy
  REJECTED = 'REJECTED', // admin từ chối — khách gửi lại được
  SUPERSEDED = 'SUPERSEDED', // admin đã tải lên bản khác thay cho file này
}

/** Bản đã ký khách gửi qua link hợp đồng — chỉ có hiệu lực sau khi admin xác nhận */
@Schema({ _id: false })
export class CustomerSignedCopy extends SignedCopy {
  @Prop({ required: true, enum: Object.values(SignedCopyReviewStatus) })
  reviewStatus: SignedCopyReviewStatus;
  @Prop({ trim: true, default: '' }) rejectReason: string;
}

export const CustomerSignedCopySchema = SchemaFactory.createForClass(CustomerSignedCopy);

// ── Phụ lục hợp đồng — sửa đổi, bổ sung sau khi hợp đồng đã chốt (FINAL) ───────

/**
 * Trạng thái phụ lục: DRAFT (admin soạn, khách chưa thấy) → FINAL (chốt, sinh PDF chính tắc, ký
 * số, giá trị được cộng vào tổng thanh toán) → CANCELLED (hủy, không còn tính vào tổng).
 */
export enum AddendumStatus {
  DRAFT = 'DRAFT',
  FINAL = 'FINAL',
  CANCELLED = 'CANCELLED',
}

/** Hạng mục bổ sung — sản phẩm trong danh mục hoặc hạng mục tự nhập (gia công, dịch vụ phát sinh) */
@Schema({ _id: false })
export class ContractAddendumItem {
  /** Trống với hạng mục tự nhập */
  @Prop({ trim: true, default: '' }) productId: string;
  @Prop({ trim: true, default: '' }) productCode: string;
  @Prop({ required: true, trim: true }) productName: string;
  @Prop({ required: true, min: 1 }) quantity: number;
  @Prop({ required: true, min: 0 }) unitPrice: number;
  @Prop({ required: true, min: 0 }) subtotal: number;
  /** Giá vốn / đơn vị — dùng khi ghi nhận tài chính, không trả về phía user */
  @Prop({ required: true, min: 0, default: 0 }) costPrice: number;
}

export const ContractAddendumItemSchema = SchemaFactory.createForClass(ContractAddendumItem);

@Schema({ timestamps: true })
export class ContractAddendum {
  _id: Types.ObjectId;

  /** Số thứ tự phụ lục trong hợp đồng — không dùng lại số của phụ lục đã xoá/hủy */
  @Prop({ required: true, min: 1 }) addendumNo: number;

  @Prop({ default: AddendumStatus.DRAFT, enum: Object.values(AddendumStatus) })
  status: AddendumStatus;

  /** Tiêu đề ngắn, VD: "Bổ sung 20 móc khoá + gia công khắc tên" */
  @Prop({ trim: true, default: '' }) title: string;

  /** Nội dung sửa đổi, bổ sung khác (in ở Điều 1 của phụ lục) */
  @Prop({ trim: true, default: '' }) content: string;

  @Prop({ type: [ContractAddendumItemSchema], default: [] })
  items: ContractAddendumItem[];

  /** Giá trị phụ lục = tổng thành tiền các hạng mục — cộng vào tổng thanh toán khi FINAL */
  @Prop({ required: true, min: 0, default: 0 }) amount: number;

  /** Lịch thanh toán giá trị phụ lục — tổng % = 100 (khi amount > 0) */
  @Prop({ type: [PaymentInstallmentSchema], default: [] })
  paymentSchedule: PaymentInstallment[];

  /** Thời gian giao các hạng mục bổ sung — trống: theo Hợp đồng */
  @Prop() deliveryDate?: Date;

  /** Ngày ký phụ lục — mặc định ngày chốt */
  @Prop() signDate?: Date;

  /** PDF chính tắc chưa ký — sinh 1 lần khi chốt, không regenerate sau đó */
  @Prop() unsignedPdfUrl?: string;
  @Prop() unsignedPdfPublicId?: string;
  @Prop() unsignedPdfGeneratedAt?: Date;

  @Prop({ type: PartyBSignatureSchema, default: () => ({}) })
  partyBSignature: PartyBSignature;

  @Prop({ type: PartyASignatureSchema, default: () => ({}) })
  partyASignature: PartyASignature;

  @Prop() finalizedAt?: Date;
  @Prop() cancelledAt?: Date;
  @Prop({ trim: true, default: '' }) cancelReason: string;
  @Prop({ trim: true, default: '' }) createdBy: string;

  createdAt: Date;
  updatedAt: Date;
}

export const ContractAddendumSchema = SchemaFactory.createForClass(ContractAddendum);

/** Lịch thanh toán mặc định của phụ lục — gộp vào lần thanh toán cuối của hợp đồng */
export const DEFAULT_ADDENDUM_PAYMENT_SCHEDULE: { percent: number; timing: string }[] = [
  { percent: 100, timing: 'cùng thời điểm thanh toán lần cuối theo Điều 3.2 của Hợp đồng' },
];

/**
 * Số phụ lục bắt đầu theo mẫu hợp đồng — JOYLOVE_ADVANCE đã có sẵn Phụ lục 01, 02 trong văn bản
 * hợp đồng nên phụ lục sửa đổi, bổ sung đầu tiên là Phụ lục 03.
 */
export const ADDENDUM_NO_START: Partial<Record<ContractTemplate, number>> = {
  [ContractTemplate.JOYLOVE_ADVANCE]: 3,
};

/**
 * Lịch thanh toán mặc định (Điều 3.2) — Lần 1: tạm ứng 50%, Lần 2: 50% còn lại khi đủ điều kiện
 * (nhận đủ hàng, nghiệm thu đạt, đủ hồ sơ thanh toán — nội dung điều kiện in trong văn bản HĐ).
 * Hợp đồng DEFAULT lập trước đó có thể vẫn lưu lịch 3 đợt (50/40/10) — xem LEGACY_PAYMENT_SCHEDULE_LENGTHS.
 */
export const DEFAULT_PAYMENT_SCHEDULE: { percent: number; timing: string }[] = [
  {
    percent: 50,
    timing:
      'trong vòng 07 ngày kể từ ngày ký kết Hợp đồng sau khi Bên A nhận được đầy đủ bảng báo giá và đề nghị thanh toán tạm ứng từ Bên B',
  },
  {
    percent: 50,
    timing: 'trong vòng 07 ngày kể từ ngày đồng thời đáp ứng đầy đủ các điều kiện sau',
  },
];

/** Số đợt của lịch thanh toán cũ vẫn được chấp nhận khi sửa hợp đồng đã lưu theo lịch đó */
export const LEGACY_PAYMENT_SCHEDULE_LENGTHS: Partial<Record<ContractTemplate, number[]>> = {
  [ContractTemplate.DEFAULT]: [3],
};

/** Lịch thanh toán mặc định theo template — số phần tử cũng là số đợt bắt buộc của template đó */
export const TEMPLATE_PAYMENT_SCHEDULES: Record<ContractTemplate, { percent: number; timing: string }[]> = {
  [ContractTemplate.DEFAULT]: DEFAULT_PAYMENT_SCHEDULE,
  [ContractTemplate.JOYLOVE_ADVANCE]: [
    { percent: 60, timing: 'chậm nhất trong 07 ngày làm việc kể từ ngày ký Hợp đồng' },
    { percent: 40, timing: 'chậm nhất trong 07 ngày làm việc kể từ ngày nghiệm thu theo Điều 4.3' },
  ],
};

@Schema({ timestamps: true })
export class Contract {
  _id: Types.ObjectId;

  /** Số hợp đồng, VD: 0001/HĐ-2026 */
  @Prop({ required: true, unique: true, trim: true })
  contractNo: string;

  @Prop({ default: ContractStatus.NEW, enum: Object.values(ContractStatus) })
  status: ContractStatus;

  /** TEMPLATE: văn bản dựng từ template + dữ liệu; IMPORTED: văn bản là file PDF admin tải lên */
  @Prop({ default: ContractSource.TEMPLATE, enum: Object.values(ContractSource) })
  source: ContractSource;

  /** Mẫu văn bản (chỉ có ý nghĩa với source = TEMPLATE) — hợp đồng cũ không có field này coi như DEFAULT */
  @Prop({ default: ContractTemplate.DEFAULT, enum: Object.values(ContractTemplate) })
  template: ContractTemplate;

  /** Tên / tiêu đề hợp đồng — dùng cho hợp đồng import (template mặc định là HĐ thiết kế & sản xuất in 3D) */
  @Prop({ trim: true, default: '' })
  title: string;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  userId: Types.ObjectId;

  /** SĐT đăng nhập của người yêu cầu (đã chuẩn hoá 0xxxxxxxxx) */
  @Prop({ required: true, trim: true })
  userPhone: string;

  /** Token trên URL công khai gửi cho khách */
  @Prop({ required: true, unique: true })
  accessToken: string;

  /** Mã bảo mật 8 ký tự — chỉ xem được qua endpoint reveal (yêu cầu mật khẩu admin) */
  @Prop({ required: true, select: false })
  securityCode: string;

  @Prop({ type: [ContractItemSchema], required: true, default: [] })
  items: ContractItem[];

  @Prop({ required: true, min: 0, default: 0 })
  totalAmount: number;

  /** Bên A — bên đặt hàng (khách điền) */
  @Prop({ type: ContractPartySchema, default: () => ({}) })
  partyA: ContractParty;

  /**
   * Bên A là Công ty hay Cá nhân — hợp đồng mới luôn có (mặc định COMPANY, set ở service). Cố ý không
   * đặt default ở schema: hợp đồng cũ / import không có field này vẫn in nhãn "Mã số thuế / CCCD".
   */
  @Prop({ enum: Object.values(PartyAType) })
  partyAType?: PartyAType;

  /** Bên B — bên thiết kế và sản xuất */
  @Prop({ type: ContractPartySchema, default: () => ({}) })
  partyB: ContractParty;

  @Prop({ trim: true, default: 'TP. Hồ Chí Minh' }) signPlace: string;
  @Prop() signDate?: Date;

  /** Điều 1.2 — yêu cầu kỹ thuật khác */
  @Prop({ trim: true, default: '' }) technicalRequirements: string;

  /**
   * Điều 3.2 — lịch thanh toán chia đợt, số đợt cố định theo template (DEFAULT 3 đợt 50/40/10,
   * JOYLOVE_ADVANCE 2 đợt 60/40) — admin có thể chỉnh % và mốc thời gian
   */
  @Prop({ type: [PaymentInstallmentSchema], default: () => DEFAULT_PAYMENT_SCHEDULE })
  paymentSchedule: PaymentInstallment[];

  /** Điều 3.3 — thông tin thanh toán: admin chọn Công ty hoặc Cá nhân, giá trị bên dưới set theo lựa chọn */
  @Prop({ enum: Object.values(PaymentInfoType), default: PaymentInfoType.COMPANY })
  paymentInfoType: PaymentInfoType;

  @Prop({ trim: true, default: '' }) bankAccountNumber: string;
  @Prop({ trim: true, default: '' }) bankName: string;
  @Prop({ trim: true, default: '' }) bankAccountHolder: string;

  /** Điều 4.1 — ngày giao hàng */
  @Prop() deliveryDate?: Date;

  /** Điều 4.2 — địa điểm giao hàng (khách điền) */
  @Prop({ trim: true, default: '' }) deliveryAddress: string;

  /** Ghi chú của khách khi submit */
  @Prop({ trim: true, default: '' }) userNote: string;

  /** Ghi chú nội bộ của admin — không trả về phía user */
  @Prop({ trim: true, default: '' }) adminNote: string;

  @Prop({ trim: true, default: '' }) closeReason: string;

  @Prop() submittedAt?: Date;
  @Prop() finalizedAt?: Date;
  @Prop() successAt?: Date;
  @Prop() closedAt?: Date;

  /** Chỉ có khi admin force hoàn tất (thiếu chữ ký) — nội bộ, không trả về phía khách */
  @Prop({ type: ContractForceSuccessSchema })
  forceSuccess?: ContractForceSuccess;

  /** Bản ghi doanh thu tự tạo khi chuyển SUCCESS */
  @Prop({ type: Types.ObjectId, ref: 'ExternalRevenue' })
  revenueEntryId?: Types.ObjectId;

  /** Chống dò mã bảo mật */
  @Prop({ default: 0 }) unlockAttempts: number;
  @Prop() lockedUntil?: Date;

  @Prop({ type: [ContractStatusHistorySchema], default: [] })
  statusHistory: ContractStatusHistory[];

  @Prop({ type: Types.ObjectId, ref: 'Staff', required: true })
  createdBy: Types.ObjectId;

  // ── Ký số (PAdES) ──────────────────────────────────────────────────────────
  /** PDF chính tắc chưa ký — sinh 1 lần duy nhất khi chuyển FINAL, không regenerate sau đó */
  @Prop() unsignedPdfUrl?: string;
  @Prop() unsignedPdfPublicId?: string;
  @Prop() unsignedPdfGeneratedAt?: Date;

  // ── Hợp đồng import (source = IMPORTED) ────────────────────────────────────
  @Prop({ type: ImportedDocumentSchema })
  importedDocument?: ImportedDocument;

  /** Giá vốn nhập tay — HĐ import không có danh sách sản phẩm để tính giá vốn khi ghi nhận tài chính */
  @Prop({ min: 0, default: 0 })
  importedCostAmount: number;

  /**
   * Hai bên đã ký ngoài hệ thống (ký tay / bản scan đã ký) — cho phép chuyển SUCCESS mà không cần
   * chữ ký của hai bên trên hệ thống. Chỉ áp dụng cho hợp đồng import.
   */
  @Prop({ default: false })
  offlineSigned: boolean;

  @Prop({ type: PartyBSignatureSchema, default: () => ({}) })
  partyBSignature: PartyBSignature;

  @Prop({ type: PartyASignatureSchema, default: () => ({}) })
  partyASignature: PartyASignature;

  /** Bản hợp đồng đã có chữ ký hai bên (admin tải lên, hoặc khách gửi và admin đã xác nhận) */
  @Prop({ type: SignedCopySchema })
  signedCopy?: SignedCopy;

  /** Bản đã ký khách gửi gần nhất */
  @Prop({ type: CustomerSignedCopySchema })
  customerSignedCopy?: CustomerSignedCopy;

  // ── Phụ lục hợp đồng ───────────────────────────────────────────────────────
  @Prop({ type: [ContractAddendumSchema], default: [] })
  addenda: ContractAddendum[];

  /**
   * Tổng giá trị các phụ lục đã chốt (FINAL) — tính lại mỗi khi phụ lục thay đổi. totalAmount
   * giữ nguyên giá trị hợp đồng gốc (văn bản hợp đồng in theo giá trị này); tổng thanh toán =
   * totalAmount + addendaAmount.
   */
  @Prop({ min: 0, default: 0 })
  addendaAmount: number;

  @Prop({ default: false }) isDeleted: boolean;
  @Prop() deletedAt?: Date;
  @Prop() deletedBy?: string;

  createdAt: Date;
  updatedAt: Date;
}

export const ContractSchema = SchemaFactory.createForClass(Contract);

ContractSchema.index({ status: 1, createdAt: -1 });
ContractSchema.index({ userPhone: 1 });
ContractSchema.index({ isDeleted: 1 });
ContractSchema.index({ source: 1, createdAt: -1 });

ContractSchema.pre(/^find/, function (this: any, next: () => void) {
  if (this.getFilter().isDeleted === undefined) {
    this.where({ isDeleted: false });
  }
  next();
});
