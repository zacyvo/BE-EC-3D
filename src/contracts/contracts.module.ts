import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { JwtModule } from '@nestjs/jwt';
import { ContractsService } from './contracts.service';
import { ContractAddendaService } from './contract-addenda.service';
import { ContractSignedCopyService } from './contract-signed-copy.service';
import { AdminContractSignedCopyController, PublicContractSignedCopyController } from './contract-signed-copy.controller';
import { AdminContractAddendaController, PublicContractAddendaController } from './contract-addenda.controller';
import {
  AdminContractsController,
  PublicContractsController,
} from './contracts.controller';
import { Contract, ContractSchema } from './schemas/contract.schema';
import { Product, ProductSchema } from '../products/schemas/product.schema';
import { UsersModule } from '../users/users.module';
import { StaffModule } from '../staff/staff.module';
import { AuditModule } from '../audit/audit.module';
import { ExternalRevenueModule } from '../external-revenue/external-revenue.module';
import { DocumentSigningModule } from '../document-signing/document-signing.module';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Contract.name, schema: ContractSchema },
      { name: Product.name, schema: ProductSchema },
    ]),
    JwtModule.register({}),
    UsersModule,
    StaffModule,
    AuditModule,
    ExternalRevenueModule, // exports ExternalRevenue model — dùng ghi nhận tài chính khi SUCCESS
    DocumentSigningModule, // PDF generation + PAdES verify — xem backend/src/document-signing/
  ],
  controllers: [
    AdminContractsController,
    PublicContractsController,
    AdminContractAddendaController,
    PublicContractAddendaController,
    AdminContractSignedCopyController,
    PublicContractSignedCopyController,
  ],
  providers: [ContractsService, ContractAddendaService, ContractSignedCopyService],
  // EInvoiceModule dùng để xác thực phiên hợp đồng khi khách xem hoá đơn liên kết
  exports: [ContractsService],
})
export class ContractsModule {}
