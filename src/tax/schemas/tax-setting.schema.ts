import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';
import {
  ChannelRule,
  FirstQuarterScope,
  TAX_CHANNELS,
  TaxActivity,
  TaxChannel,
  TaxFilingMode,
  TaxIndustryGroup,
} from '../tax.constants';

export type TaxSettingDocument = TaxSetting & Document;

@Schema({ _id: false })
export class TaxpayerInfo {
  @Prop({ required: true, trim: true }) name: string;
  @Prop({ required: true, trim: true }) taxCode: string;
  /** Người ký tờ khai. */
  @Prop({ trim: true, default: '' }) representative: string;
  @Prop({ trim: true, default: '' }) address: string;
  @Prop({ trim: true, default: '' }) phone: string;
  @Prop({ trim: true, default: '' }) email: string;
}
export const TaxpayerInfoSchema = SchemaFactory.createForClass(TaxpayerInfo);

@Schema({ _id: false })
export class TaxBankAccount {
  @Prop({ required: true, trim: true }) number: string;
  @Prop({ required: true, trim: true }) holder: string;
  @Prop({ required: true, trim: true }) bank: string;
  /** Cột [09] mẫu 01/BK-STK. */
  @Prop({ default: 'NEW', enum: ['NEW', 'CHANGED', 'CLOSED'] }) status: 'NEW' | 'CHANGED' | 'CLOSED';
}
export const TaxBankAccountSchema = SchemaFactory.createForClass(TaxBankAccount);

@Schema({ _id: false })
export class TaxChannelRule implements ChannelRule {
  @Prop({ required: true, enum: TAX_CHANNELS }) channel: TaxChannel;
  @Prop({ required: true, enum: Object.values(TaxActivity) }) activity: TaxActivity;
  @Prop({ required: true, enum: Object.values(TaxIndustryGroup) }) group: TaxIndustryGroup;
}
const TaxChannelRuleSchema = SchemaFactory.createForClass(TaxChannelRule);

/** Một bản ghi duy nhất (`key: 'default'`). Chưa có bản ghi → dùng giá trị gợi ý, chưa xác nhận. */
@Schema({ timestamps: true })
export class TaxSetting {
  @Prop({ default: 'default', unique: true }) key: string;

  @Prop({ type: TaxpayerInfoSchema, required: true }) taxpayer: TaxpayerInfo;
  /** 00:00 giờ VN ngày bắt đầu kinh doanh — doanh thu trước ngày này không đưa vào tờ khai. */
  @Prop({ required: true }) businessStartDate: Date;
  /** Mã địa điểm kinh doanh do cơ quan thuế cấp (nếu có). */
  @Prop({ trim: true, default: '' }) locationCode: string;
  @Prop({ type: [TaxChannelRuleSchema], default: [] }) channelRules: TaxChannelRule[];
  @Prop({ default: TaxFilingMode.AUTO, enum: Object.values(TaxFilingMode) }) filingMode: TaxFilingMode;
  @Prop({ default: FirstQuarterScope.QUARTER_ONLY, enum: Object.values(FirstQuarterScope) })
  firstQuarterScope: FirstQuarterScope;
  @Prop({ type: [TaxBankAccountSchema], default: [] }) bankAccounts: TaxBankAccount[];
  /** Ngày đã nộp 01/BK-STK (thông báo số tài khoản) cho cơ quan thuế. */
  @Prop() bankAccountsNotifiedAt?: Date;
  @Prop({ default: false }) zaloReminderEnabled: boolean;

  /** Admin đã kiểm tra và lưu thông tin người nộp thuế. Chưa có → không tự lập, không cho nộp. */
  @Prop() confirmedAt?: Date;
  @Prop() confirmedBy?: string;
}

export const TaxSettingSchema = SchemaFactory.createForClass(TaxSetting);
