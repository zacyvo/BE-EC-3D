import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type TaxReminderDocument = TaxReminder & Document;

/** Sổ chống gửi trùng nhắc thuế: ghi trước khi gửi, khoá duy nhất theo sự kiện + người nhận. */
@Schema({ timestamps: true })
export class TaxReminder {
  @Prop({ required: true, unique: true }) key: string;
  @Prop({ required: true }) text: string;
  @Prop() sentAt?: Date;
  @Prop() errorCode?: string;
}

export const TaxReminderSchema = SchemaFactory.createForClass(TaxReminder);
