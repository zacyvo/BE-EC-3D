import { Transform } from 'class-transformer';
import { IsInt, Matches, Min, ValidateIf } from 'class-validator';

/** Amount as it appears in a bank notification: 490000, "490000", "+490,000VND", "490.000 đ".
 * Anything else — including an outgoing "-490,000VND" — is NaN, which fails validation. */
export function parseVndAmount(raw: unknown): number {
  if (typeof raw === 'number') return raw;
  if (typeof raw !== 'string') return NaN;
  const m = /^\+?\s*(\d{1,3}(?:,\d{3})+|\d{1,3}(?:\.\d{3})+|\d+)\s*(?:VND|VNĐ|đ|d)?$/i.exec(raw.trim());
  return m ? Number(m[1].replace(/[.,]/g, '')) : NaN;
}

export class PaymentWebhookDto {
  /** The order code in the bank transfer description (payment.reference), e.g. "LG6A1B2C3D" —
   * the lengths of PAYMENT_REFERENCE_LENGTHS. Some banks lowercase the description. */
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @Matches(/^LG(?:[0-9A-F]{8}|[0-9A-F]{16}|[0-9A-F]{22})$/, {
    message: 'orderId phải là mã đơn trong nội dung chuyển khoản, ví dụ LG6A1B2C3D',
  })
  orderId: string;

  /** Amount received. When sent it must equal the order total. Only a truly absent field skips the
   * check: null / "" (the caller failed to read the amount) is refused, not ignored. Reads `obj`
   * because implicit conversion has already turned "490,000" into NaN in `value`. */
  @Transform(({ obj }) => (obj.amount === undefined ? undefined : parseVndAmount(obj.amount)))
  @ValidateIf((dto: PaymentWebhookDto) => dto.amount !== undefined)
  @IsInt({ message: 'amount phải là số tiền nhận được (VND), ví dụ 490000 hoặc "+490,000VND"' })
  @Min(1, { message: 'amount phải lớn hơn 0' })
  amount?: number;
}
