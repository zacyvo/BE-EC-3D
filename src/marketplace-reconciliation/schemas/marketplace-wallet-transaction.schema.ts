import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MongooseSchema } from 'mongoose';
import { ReconciliationChannel, WalletGroup } from '../reconciliation.constants';

/** Một giao dịch trên ví người bán của sàn (Shopee: payment/get_wallet_transaction_list). */
@Schema({ timestamps: true, collection: 'marketplace_wallet_transactions' })
export class MarketplaceWalletTransaction {
  @Prop({ required: true, enum: Object.values(ReconciliationChannel), type: String }) channel: ReconciliationChannel;
  @Prop({ required: true }) transactionId: string;
  @Prop({ required: true }) occurredAt: Date;
  @Prop({ required: true }) type: string;
  @Prop({ required: true, enum: Object.values(WalletGroup), type: String }) group: WalletGroup;
  /** Có dấu: + tiền vào ví, − tiền ra khỏi ví. */
  @Prop({ required: true }) amount: number;
  @Prop() balanceAfter?: number;
  @Prop() status?: string;
  @Prop() orderSn?: string;
  @Prop() description?: string;
  @Prop({ type: MongooseSchema.Types.Mixed }) raw?: Record<string, unknown>;
}

export type MarketplaceWalletTransactionDocument = HydratedDocument<MarketplaceWalletTransaction>;
export const MarketplaceWalletTransactionSchema = SchemaFactory.createForClass(MarketplaceWalletTransaction);
MarketplaceWalletTransactionSchema.index({ channel: 1, transactionId: 1 }, { unique: true });
MarketplaceWalletTransactionSchema.index({ channel: 1, occurredAt: 1 });
