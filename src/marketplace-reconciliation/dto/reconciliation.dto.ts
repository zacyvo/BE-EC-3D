import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';

export class ReconciliationMonthQueryDto {
  @Type(() => Number) @IsInt() @Min(2020) @Max(2100) year: number;
  @Type(() => Number) @IsInt() @Min(1) @Max(12) month: number;
}

export class StartReconciliationDto extends ReconciliationMonthQueryDto {
  /** Lấy lại chi tiết mọi đơn, kể cả đơn đã có và không đổi số. */
  @IsOptional() @IsBoolean() force?: boolean;
}

export class AcknowledgeSettlementDto {
  @IsString() @MinLength(3, { message: 'Ghi chú tối thiểu 3 ký tự' }) @MaxLength(500) note: string;
}

export class ResyncOrdersDto {
  @IsArray()
  @ArrayMinSize(1, { message: 'Chưa chọn đơn nào' })
  @ArrayMaxSize(100, { message: 'Mỗi lần tối đa 100 đơn' })
  @IsString({ each: true })
  @MaxLength(40, { each: true })
  orderSns: string[];
}
