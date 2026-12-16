import {
  Body,
  ConflictException,
  Controller,
  HttpCode,
  Logger,
  NotFoundException,
  Post,
  UnprocessableEntityException,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ClientIpThrottlerGuard } from '../common/client-ip-throttler.guard';
import { PaymentConfirmationSource } from '../orders/schemas/order.schema';
import { PaymentWebhookDto } from './dto/payment-webhook.dto';
import {
  ConfirmActor,
  ConfirmOutcome,
  describeConfirmOutcome,
  PaymentConfirmationService,
} from './payment-confirmation.service';
import { PaymentWebhookGuard } from './payment-webhook.guard';
import { PaymentEventResult } from './schemas/payment-event.schema';

const WEBHOOK_ACTOR: ConfirmActor = {
  source: PaymentConfirmationSource.WEBHOOK,
  actorId: 'webhook:payment',
  actorName: 'Webhook thanh toán',
};

/**
 * Server-to-server: POST /api/v1/webhooks/payment — "the transfer for this order has arrived".
 * Same PaymentConfirmationService as the Admin CMS button and the Zalo Bot command: payment → PAID,
 * a PENDING / CONFIRMED order → PROCESSING.
 *
 * Safe to retry: a repeated call answers 200 ALREADY_PAID and changes nothing. With `amount`, the
 * order is only confirmed when it equals the order total; without it, the caller must have checked
 * that itself.
 */
@Controller('webhooks/payment')
export class PaymentWebhookController {
  private readonly logger = new Logger(PaymentWebhookController.name);

  constructor(private readonly confirmation: PaymentConfirmationService) {}

  @Post()
  @HttpCode(200)
  @UseGuards(ClientIpThrottlerGuard, PaymentWebhookGuard)
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  async receive(@Body() dto: PaymentWebhookDto) {
    const outcome = await this.confirmOrder(dto);
    if (outcome.result !== PaymentEventResult.SUCCESS && outcome.result !== PaymentEventResult.ALREADY_PAID) {
      this.logger.warn(`Webhook thanh toán: ${dto.orderId} → ${outcome.result}`);
      throw this.toHttpError(outcome);
    }
    const { order } = outcome;
    return {
      orderId: dto.orderId,
      result: outcome.result,
      paymentStatus: order.payment!.status,
      orderStatus: order.status,
      amount: order.payment!.amount,
    };
  }

  private async confirmOrder({ orderId, amount }: PaymentWebhookDto): Promise<ConfirmOutcome> {
    const resolved = await this.confirmation.resolveOrder({ kind: 'REFERENCE', value: orderId });
    if ('order' in resolved) return this.confirmation.confirm(resolved.order, WEBHOOK_ACTOR, { receivedAmount: amount });
    await this.confirmation.recordUnresolved(resolved, WEBHOOK_ACTOR);
    return resolved;
  }

  /** 409 = worth retrying; 404 / 422 = a person has to look at it. */
  private toHttpError(outcome: ConfirmOutcome) {
    const body = { message: describeConfirmOutcome(outcome), errorCode: outcome.result };
    switch (outcome.result) {
      case PaymentEventResult.NOT_FOUND:
        return new NotFoundException(body);
      case PaymentEventResult.CONFLICT:
      case PaymentEventResult.AMOUNT_CHANGED:
        return new ConflictException(body);
      default:
        return new UnprocessableEntityException(body);
    }
  }
}
