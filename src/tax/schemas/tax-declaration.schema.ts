import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Schema as MongooseSchema, Types } from 'mongoose';
import { TaxDeclarationStatus, TaxFormType, TaxPeriodType } from '../tax.constants';
import { LedgerRow, TaxLine, TaxTotals } from '../tax-engine.util';
import { TaxpayerInfo, TaxpayerInfoSchema } from './tax-setting.schema';

export type TaxDeclarationDocument = TaxDeclaration & Document;

/** Cách xử lý thuế sàn đã nộp thay khi cả năm ≤ 1 tỷ (mục E mẫu 01/TKN-CNKD). */
export type TaxRefundMode = 'NONE' | 'REFUND' | 'OFFSET';

@Schema({ _id: false })
export class TaxRefund {
  @Prop({ default: 'NONE', enum: ['NONE', 'REFUND', 'OFFSET'] }) mode: TaxRefundMode;
  @Prop({ trim: true, default: '' }) holder: string;
  @Prop({ trim: true, default: '' }) number: string;
  @Prop({ trim: true, default: '' }) bank: string;
}
const TaxRefundSchema = SchemaFactory.createForClass(TaxRefund);

@Schema({ _id: false })
export class TaxWithheldOverride {
  @Prop({ required: true, min: 0 }) vat: number;
  @Prop({ required: true, min: 0 }) pit: number;
}
const TaxWithheldOverrideSchema = SchemaFactory.createForClass(TaxWithheldOverride);

@Schema({ _id: false })
export class TaxSubmission {
  @Prop({ required: true }) submittedAt: Date;
  /** Mã giao dịch / mã hồ sơ cổng thuế trả về sau khi nộp. */
  @Prop({ required: true, trim: true }) transactionCode: string;
  @Prop({ required: true, enum: ['PORTAL', 'ETAX_MOBILE', 'OFFICE'] }) channel: 'PORTAL' | 'ETAX_MOBILE' | 'OFFICE';
  @Prop({ trim: true, default: '' }) note: string;
  @Prop({ required: true }) by: string;
}
const TaxSubmissionSchema = SchemaFactory.createForClass(TaxSubmission);

@Schema({ _id: false })
export class TaxPayment {
  @Prop({ required: true }) paidAt: Date;
  @Prop({ required: true, min: 0 }) amount: number;
  @Prop({ trim: true, default: '' }) reference: string;
  @Prop({ required: true }) by: string;
}
const TaxPaymentSchema = SchemaFactory.createForClass(TaxPayment);

@Schema({ _id: false })
export class TaxHistoryEntry {
  @Prop({ required: true }) at: Date;
  /** staff id, hoặc 'system' khi tự động. */
  @Prop({ required: true }) by: string;
  @Prop({ required: true }) action: string;
  @Prop() note?: string;
}
const TaxHistoryEntrySchema = SchemaFactory.createForClass(TaxHistoryEntry);

/**
 * Một tờ khai. Số liệu là ẢNH CHỤP lúc tính (`computedAt`), chỉ đổi khi admin bấm cập nhật ở trạng
 * thái DRAFT; tờ khai đã nộp không bao giờ tự đổi — dữ liệu bán hàng thay đổi sau đó được báo lệch
 * để lập tờ khai bổ sung (amendmentNo 1, 2…).
 */
@Schema({ timestamps: true })
export class TaxDeclaration {
  _id: Types.ObjectId;

  @Prop({ required: true }) periodKey: string;
  @Prop({ required: true }) year: number;
  @Prop({ required: true }) periodType: TaxPeriodType;
  @Prop({ required: true }) periodLabel: string;
  @Prop({ required: true }) periodFrom: Date;
  /** Không bao gồm. */
  @Prop({ required: true }) periodTo: Date;
  @Prop({ required: true }) statutoryDeadline: Date;
  @Prop({ required: true }) deadline: Date;
  @Prop({ required: true, enum: Object.values(TaxFormType) }) formType: TaxFormType;
  @Prop({ default: false }) newBusiness: boolean;
  @Prop({ default: false }) firstOverThreshold: boolean;

  /** 0 = lần đầu; n = bổ sung lần thứ n. */
  @Prop({ default: 0 }) amendmentNo: number;
  @Prop({ default: TaxDeclarationStatus.DRAFT, enum: Object.values(TaxDeclarationStatus) })
  status: TaxDeclarationStatus;

  @Prop({ type: TaxpayerInfoSchema, required: true }) taxpayer: TaxpayerInfo;
  @Prop({ trim: true, default: '' }) locationCode: string;

  @Prop({ type: [MongooseSchema.Types.Mixed], default: [] }) lines: TaxLine[];
  @Prop({ type: MongooseSchema.Types.Mixed, required: true }) totals: TaxTotals;
  @Prop({ type: [MongooseSchema.Types.Mixed], default: [] })
  bySource: { channel: string; label: string; count: number; amount: number }[];
  @Prop({ default: 0 }) deductionCarry: number;
  @Prop({ default: 0 }) platformRevenue: number;
  /** Doanh thu luỹ kế cả năm đến hết kỳ (mọi kênh). */
  @Prop({ default: 0 }) cumulativeRevenue: number;
  /** Thuế sàn khấu trừ ước tính — so với số admin nhập từ chứng từ. */
  @Prop({ type: MongooseSchema.Types.Mixed }) withheldEstimate: { vat: number; pit: number };
  /** Thuế sàn khấu trừ dùng khi chưa nhập theo chứng từ: số thật của đơn có đối soát + ước tính phần còn lại. */
  @Prop({ type: MongooseSchema.Types.Mixed }) withheldPlatform?: {
    vat: number;
    pit: number;
    actualOrders: number;
    actualVat: number;
    actualPit: number;
    estimatedRows: number;
  };
  @Prop({ type: TaxWithheldOverrideSchema }) withheldOverride?: TaxWithheldOverride;
  @Prop({ type: TaxRefundSchema, default: () => ({}) }) refund: TaxRefund;
  /** Bảng kê từng dòng doanh thu tại lúc tính — lưu lại để giải trình với cơ quan thuế. */
  @Prop({ type: [MongooseSchema.Types.Mixed], default: [], select: false }) ledger: LedgerRow[];
  @Prop({ required: true }) computedAt: Date;

  @Prop({ type: TaxSubmissionSchema }) submission?: TaxSubmission;
  @Prop({ trim: true }) resultNote?: string;
  @Prop({ type: TaxPaymentSchema }) payment?: TaxPayment;
  @Prop({ trim: true, default: '' }) note: string;
  @Prop({ type: [TaxHistoryEntrySchema], default: [] }) history: TaxHistoryEntry[];

  createdAt: Date;
  updatedAt: Date;
}

export const TaxDeclarationSchema = SchemaFactory.createForClass(TaxDeclaration);
TaxDeclarationSchema.index({ periodKey: 1, amendmentNo: 1 }, { unique: true });
TaxDeclarationSchema.index({ year: 1 });
