import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEmail,
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  NotEquals,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { FirstQuarterScope, TAX_CHANNELS, TaxActivity, TaxChannel, TaxFilingMode, TaxIndustryGroup } from '../tax.constants';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MESSAGE = 'Ngày phải có dạng YYYY-MM-DD';

export class TaxYearQueryDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(2020) @Max(2100) year?: number;
}

export class TaxpayerDto {
  @IsString() @IsNotEmpty({ message: 'Vui lòng nhập tên người nộp thuế' }) @MaxLength(200) name: string;
  @Matches(/^\d{10}(-?\d{3})?$|^\d{12}$/, { message: 'Mã số thuế phải có 10, 12 hoặc 13 chữ số' }) taxCode: string;
  @IsString() @IsNotEmpty({ message: 'Vui lòng nhập họ tên người đại diện' }) @MaxLength(200) representative: string;
  @IsString() @MaxLength(300) address: string;
  @IsString() @MaxLength(20) phone: string;
  @ValidateIf((o) => !!o.email) @IsEmail({}, { message: 'Email không hợp lệ' }) email: string;
}

export class TaxChannelRuleDto {
  @IsIn(TAX_CHANNELS) channel: TaxChannel;
  @IsEnum(TaxActivity) activity: TaxActivity;
  @IsEnum(TaxIndustryGroup) group: TaxIndustryGroup;
}

export class TaxBankAccountDto {
  @Matches(/^[0-9A-Za-z]{4,30}$/, { message: 'Số tài khoản chỉ gồm chữ và số (4–30 ký tự)' }) number: string;
  @IsString() @IsNotEmpty({ message: 'Vui lòng nhập tên chủ tài khoản' }) @MaxLength(200) holder: string;
  @IsString() @IsNotEmpty({ message: 'Vui lòng nhập ngân hàng' }) @MaxLength(200) bank: string;
  @IsIn(['NEW', 'CHANGED', 'CLOSED']) status: 'NEW' | 'CHANGED' | 'CLOSED';
}

export class UpdateTaxSettingDto {
  @ValidateNested() @Type(() => TaxpayerDto) taxpayer: TaxpayerDto;
  @Matches(DAY, { message: DAY_MESSAGE }) @IsDateString({ strict: true }, { message: DAY_MESSAGE }) businessStartDate: string;
  @IsOptional() @IsString() @MaxLength(30) locationCode?: string;
  @IsArray()
  @ArrayMaxSize(TAX_CHANNELS.length)
  @ArrayUnique((r: TaxChannelRuleDto) => r.channel)
  @ValidateNested({ each: true })
  @Type(() => TaxChannelRuleDto)
  channelRules: TaxChannelRuleDto[];
  @IsEnum(TaxFilingMode) filingMode: TaxFilingMode;
  @IsEnum(FirstQuarterScope) firstQuarterScope: FirstQuarterScope;
  @IsArray()
  @ArrayMaxSize(20)
  @ArrayUnique((a: TaxBankAccountDto) => a.number, { message: 'Số tài khoản bị trùng' })
  @ValidateNested({ each: true })
  @Type(() => TaxBankAccountDto)
  bankAccounts: TaxBankAccountDto[];
  /** null / bỏ trống = chưa nộp 01/BK-STK. */
  @IsOptional() @Matches(DAY, { message: DAY_MESSAGE }) @IsDateString({ strict: true }, { message: DAY_MESSAGE }) bankAccountsNotifiedAt?: string | null;
  @IsBoolean() zaloReminderEnabled: boolean;
}

export class CreateTaxDeclarationDto {
  @Matches(/^\d{4}-(YEAR|H1|H2|Q[1-4])$/, { message: 'Kỳ khai không hợp lệ' }) periodKey: string;
}

export class TaxWithheldDto {
  @IsInt({ message: 'Số tiền phải là số nguyên' }) @Min(0) vat: number;
  @IsInt({ message: 'Số tiền phải là số nguyên' }) @Min(0) pit: number;
}

export class TaxRefundDto {
  @IsIn(['NONE', 'REFUND', 'OFFSET']) mode: 'NONE' | 'REFUND' | 'OFFSET';
  @IsOptional() @IsString() @MaxLength(200) holder?: string;
  @IsOptional() @IsString() @MaxLength(30) number?: string;
  @IsOptional() @IsString() @MaxLength(200) bank?: string;
}

export class UpdateTaxDeclarationDto {
  /** null = quay lại số ước tính. */
  @IsOptional() @ValidateNested() @Type(() => TaxWithheldDto) withheldOverride?: TaxWithheldDto | null;
  @IsOptional() @ValidateNested() @Type(() => TaxRefundDto) refund?: TaxRefundDto;
  @IsOptional() @IsString() @MaxLength(1000) note?: string;
}

export class CreateTaxAdjustmentDto {
  @Matches(DAY, { message: DAY_MESSAGE }) @IsDateString({ strict: true }, { message: DAY_MESSAGE }) date: string;
  @IsIn(TAX_CHANNELS) channel: TaxChannel;
  @IsInt({ message: 'Số tiền phải là số nguyên' }) @NotEquals(0, { message: 'Số tiền phải khác 0' }) amount: number;
  @IsString() @IsNotEmpty({ message: 'Vui lòng nhập lý do điều chỉnh' }) @MaxLength(300) note: string;
}

export class SubmitTaxDeclarationDto {
  /** `computedAt` của bản nháp admin đang xem — chặn ghi nhận nhầm khi số liệu vừa được tính lại. */
  @IsDateString() computedAt: string;
  @Matches(DAY, { message: DAY_MESSAGE }) @IsDateString({ strict: true }, { message: DAY_MESSAGE }) submittedAt: string;
  @IsString() @IsNotEmpty({ message: 'Vui lòng nhập mã giao dịch cổng thuế trả về' }) @MaxLength(100) transactionCode: string;
  @IsIn(['PORTAL', 'ETAX_MOBILE', 'OFFICE']) channel: 'PORTAL' | 'ETAX_MOBILE' | 'OFFICE';
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}

export class TaxResultDto {
  @IsIn(['ACCEPTED', 'REJECTED']) result: 'ACCEPTED' | 'REJECTED';
  @ValidateIf((o) => o.result === 'REJECTED' || o.note !== undefined)
  @IsString()
  @IsNotEmpty({ message: 'Vui lòng nhập lý do cơ quan thuế không chấp nhận' })
  @MaxLength(500)
  note?: string;
}

export class TaxPaymentDto {
  @Matches(DAY, { message: DAY_MESSAGE }) @IsDateString({ strict: true }, { message: DAY_MESSAGE }) paidAt: string;
  @IsInt({ message: 'Số tiền phải là số nguyên' }) @Min(1, { message: 'Số tiền phải lớn hơn 0' }) amount: number;
  @IsOptional() @IsString() @MaxLength(100) reference?: string;
}
