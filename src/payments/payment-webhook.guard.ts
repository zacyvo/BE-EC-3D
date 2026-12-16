import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, timingSafeEqual } from 'crypto';
import { Request } from 'express';

export const PAYMENT_WEBHOOK_API_KEY_HEADER = 'x-api-key';
/** SHA-256 (64 hex chars) of the API key — the key itself is never stored on the server. */
export const PAYMENT_WEBHOOK_API_KEY_HASH_ENV = 'PAYMENT_WEBHOOK_API_KEY_HASH';

/**
 * API key check of the payment webhook. The caller sends the key in `X-Api-Key`; ENV only holds its
 * SHA-256, so reading the server's environment is not enough to call the webhook. Fails closed: no
 * hash, or a value that isn't one (e.g. the raw key pasted by mistake), refuses every request.
 */
@Injectable()
export class PaymentWebhookGuard implements CanActivate {
  private readonly logger = new Logger(PaymentWebhookGuard.name);

  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const expectedHash = String(this.config.get<string>(PAYMENT_WEBHOOK_API_KEY_HASH_ENV) ?? '').trim();
    if (!/^[0-9a-f]{64}$/i.test(expectedHash)) {
      this.logger.warn(
        `Webhook thanh toán bị gọi nhưng ${PAYMENT_WEBHOOK_API_KEY_HASH_ENV} ${
          expectedHash ? 'không phải mã SHA-256 (64 ký tự hex)' : 'chưa cấu hình'
        }`,
      );
      throw new ServiceUnavailableException('Webhook not configured');
    }

    const received = context.switchToHttp().getRequest<Request>().headers[PAYMENT_WEBHOOK_API_KEY_HEADER];
    const receivedHash = createHash('sha256').update(typeof received === 'string' ? received : '').digest();
    if (!received || !timingSafeEqual(receivedHash, Buffer.from(expectedHash, 'hex'))) {
      this.logger.warn(`Webhook thanh toán: từ chối request ${received ? 'sai' : 'thiếu'} API key`);
      throw new UnauthorizedException('API key không hợp lệ');
    }
    return true;
  }
}
