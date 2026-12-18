import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuditModule } from '../audit/audit.module';
import { EInvoice, EInvoiceSchema } from '../einvoice/schemas/einvoice.schema';
import { ExternalRevenue, ExternalRevenueSchema } from '../external-revenue/schemas/external-revenue.schema';
import { MarketplaceSettlement, MarketplaceSettlementSchema } from '../marketplace-reconciliation/schemas/marketplace-settlement.schema';
import { Order, OrderSchema } from '../orders/schemas/order.schema';
import { PaymentsModule } from '../payments/payments.module';
import { Staff, StaffSchema } from '../staff/schemas/staff.schema';
import { ZaloBotModule } from '../zalo-bot/zalo-bot.module';
import { TaxAdjustment, TaxAdjustmentSchema } from './schemas/tax-adjustment.schema';
import { TaxDeclaration, TaxDeclarationSchema } from './schemas/tax-declaration.schema';
import { TaxReminder, TaxReminderSchema } from './schemas/tax-reminder.schema';
import { TaxSetting, TaxSettingSchema } from './schemas/tax-setting.schema';
import { TaxAutomationService } from './tax-automation.service';
import { TaxController } from './tax.controller';
import { TaxRevenueService } from './tax-revenue.service';
import { TaxService } from './tax.service';

/** "Khai báo thuế" cho hộ kinh doanh — xem docs/TAX_DECLARATION.md. */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: TaxSetting.name, schema: TaxSettingSchema },
      { name: TaxDeclaration.name, schema: TaxDeclarationSchema },
      { name: TaxAdjustment.name, schema: TaxAdjustmentSchema },
      { name: TaxReminder.name, schema: TaxReminderSchema },
      { name: Order.name, schema: OrderSchema },
      { name: ExternalRevenue.name, schema: ExternalRevenueSchema },
      { name: EInvoice.name, schema: EInvoiceSchema },
      { name: Staff.name, schema: StaffSchema },
      // Chỉ đọc: thuế sàn khấu trừ thật của từng đơn (Đối soát sàn).
      { name: MarketplaceSettlement.name, schema: MarketplaceSettlementSchema },
    ]),
    AuditModule,
    PaymentsModule,
    ZaloBotModule,
  ],
  controllers: [TaxController],
  providers: [TaxService, TaxRevenueService, TaxAutomationService],
})
export class TaxModule {}
