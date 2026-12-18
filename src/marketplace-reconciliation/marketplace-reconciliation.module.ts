import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuditModule } from '../audit/audit.module';
import { Order, OrderSchema } from '../orders/schemas/order.schema';
import { ShopeeOrderSyncIssue, ShopeeOrderSyncIssueSchema } from '../shopee-sync/schemas/shopee-order-sync-issue.schema';
import { ShopeeSyncModule } from '../shopee-sync/shopee-sync.module';
import { Staff, StaffSchema } from '../staff/schemas/staff.schema';
import { MarketplaceReconciliationController } from './marketplace-reconciliation.controller';
import { MarketplaceReconciliationService } from './marketplace-reconciliation.service';
import { MarketplaceReconciliationRun, MarketplaceReconciliationRunSchema } from './schemas/marketplace-reconciliation-run.schema';
import { MarketplaceSettlement, MarketplaceSettlementSchema } from './schemas/marketplace-settlement.schema';
import { MarketplaceWalletTransaction, MarketplaceWalletTransactionSchema } from './schemas/marketplace-wallet-transaction.schema';
import { ShopeeSettlementSyncService } from './shopee-settlement-sync.service';

/** "Đối soát sàn TMĐT" — xem docs/MARKETPLACE_RECONCILIATION.md. */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: MarketplaceSettlement.name, schema: MarketplaceSettlementSchema },
      { name: MarketplaceWalletTransaction.name, schema: MarketplaceWalletTransactionSchema },
      { name: MarketplaceReconciliationRun.name, schema: MarketplaceReconciliationRunSchema },
      { name: Order.name, schema: OrderSchema },
      { name: ShopeeOrderSyncIssue.name, schema: ShopeeOrderSyncIssueSchema },
      { name: Staff.name, schema: StaffSchema },
    ]),
    AuditModule,
    ShopeeSyncModule,
  ],
  controllers: [MarketplaceReconciliationController],
  providers: [MarketplaceReconciliationService, ShopeeSettlementSyncService],
})
export class MarketplaceReconciliationModule {}
