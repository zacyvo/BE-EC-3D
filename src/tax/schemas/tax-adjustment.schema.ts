import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';
import { TAX_CHANNELS, TaxChannel } from '../tax.constants';

export type TaxAdjustmentDocument = TaxAdjustment & Document;

/** Điều chỉnh doanh thu bằng tay (doanh thu ngoài hệ thống, loại đơn test…). Gắn theo NGÀY chứ không
 * theo tờ khai, nên vẫn đúng khi kỳ khai đổi từ thông báo 6 tháng sang tờ khai quý. */
@Schema({ timestamps: true })
export class TaxAdjustment {
  _id: Types.ObjectId;
  @Prop({ required: true }) date: Date;
  @Prop({ required: true, enum: TAX_CHANNELS }) channel: TaxChannel;
  /** Âm = giảm doanh thu. */
  @Prop({ required: true }) amount: number;
  @Prop({ required: true, trim: true }) note: string;
  @Prop() createdBy?: string;
  createdAt: Date;
}

export const TaxAdjustmentSchema = SchemaFactory.createForClass(TaxAdjustment);
TaxAdjustmentSchema.index({ date: 1 });
