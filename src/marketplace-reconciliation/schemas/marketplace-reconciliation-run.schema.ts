import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import { ReconciliationChannel, ReconciliationRunStatus } from '../reconciliation.constants';

@Schema({ _id: false })
export class ReconciliationRunFailure {
  @Prop({ required: true }) orderSn: string;
  @Prop({ required: true }) message: string;
}
const ReconciliationRunFailureSchema = SchemaFactory.createForClass(ReconciliationRunFailure);

/**
 * Một lượt lấy dữ liệu thanh toán từ sàn. Chỉ một lượt RUNNING mỗi sàn (index duy nhất bên dưới) —
 * đó cũng là khoá chống chạy trùng giữa các instance. updatedAt là nhịp sống của lượt.
 */
@Schema({ timestamps: true, collection: 'marketplace_reconciliation_runs' })
export class MarketplaceReconciliationRun {
  @Prop({ required: true, enum: Object.values(ReconciliationChannel), type: String }) channel: ReconciliationChannel;
  @Prop({ required: true, enum: Object.values(ReconciliationRunStatus), type: String }) status: ReconciliationRunStatus;
  /** Khoảng thời gian tiền về được lấy. */
  @Prop({ required: true }) rangeFrom: Date;
  @Prop({ required: true }) rangeTo: Date;
  @Prop({ default: false }) automatic: boolean;
  @Prop({ default: false }) force: boolean;
  @Prop({ type: Types.ObjectId, ref: 'Staff' }) startedBy?: Types.ObjectId;
  @Prop({ default: 0 }) settlementCount: number;
  @Prop({ default: 0 }) newCount: number;
  @Prop({ default: 0 }) detailFetched: number;
  @Prop({ type: [ReconciliationRunFailureSchema], default: [] }) failures: ReconciliationRunFailure[];
  @Prop({ default: 0 }) walletCount: number;
  /** Ví không lấy được (vd. app chưa có quyền) — không làm hỏng phần tiền đơn hàng. */
  @Prop() walletError?: string;
  @Prop() errorMessage?: string;
  @Prop() heartbeatAt?: Date;
  @Prop() finishedAt?: Date;
}

export type MarketplaceReconciliationRunDocument = HydratedDocument<MarketplaceReconciliationRun>;
export const MarketplaceReconciliationRunSchema = SchemaFactory.createForClass(MarketplaceReconciliationRun);
MarketplaceReconciliationRunSchema.index(
  { channel: 1 },
  { unique: true, partialFilterExpression: { status: ReconciliationRunStatus.RUNNING }, name: 'one_running_per_channel' },
);
MarketplaceReconciliationRunSchema.index({ channel: 1, createdAt: -1 });
