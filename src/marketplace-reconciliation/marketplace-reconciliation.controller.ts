import { BadRequestException, Body, Controller, Delete, Get, Param, Post, Query, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles, StaffRole } from '../auth/decorators/roles.decorator';
import { JwtStaffGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { AcknowledgeSettlementDto, ReconciliationMonthQueryDto, ResyncOrdersDto, StartReconciliationDto } from './dto/reconciliation.dto';
import { MarketplaceReconciliationService } from './marketplace-reconciliation.service';
import { buildReconciliationWorkbook, reconciliationFilename } from './reconciliation-excel.util';
import { monthRange } from './reconciliation.util';
import { ShopeeSettlementSyncService } from './shopee-settlement-sync.service';

type Actor = { sub: string };

@Controller('admin/marketplace-reconciliation')
@UseGuards(JwtStaffGuard, RolesGuard)
@Roles(StaffRole.SUPER_ADMIN, StaffRole.ADMIN)
export class MarketplaceReconciliationController {
  constructor(
    private readonly reconciliation: MarketplaceReconciliationService,
    private readonly sync: ShopeeSettlementSyncService,
  ) {}

  @Get('month')
  month(@Query() q: ReconciliationMonthQueryDto) {
    return this.reconciliation.month(q.year, q.month);
  }

  @Get('unsettled')
  unsettled() {
    return this.reconciliation.unsettled();
  }

  @Get('excel')
  async excel(@Query() q: ReconciliationMonthQueryDto, @Res() res: Response) {
    const buffer = buildReconciliationWorkbook(await this.reconciliation.month(q.year, q.month));
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${reconciliationFilename(q.year, q.month)}"`,
      'Content-Length': String(buffer.length),
    });
    res.send(buffer);
  }

  /** Lấy dữ liệu thanh toán của tháng từ Shopee (chạy nền). */
  @Post('runs')
  async start(@Body() dto: StartReconciliationDto, @CurrentUser() staff: Actor) {
    const now = new Date();
    const { from, to } = monthRange(dto.year, dto.month);
    if (from >= now) throw new BadRequestException('Tháng này chưa bắt đầu');
    const run = await this.sync.start(staff.sub, { from, to: to > now ? now : to }, !!dto.force);
    return { _id: run._id, status: run.status };
  }

  @Get('runs/:id')
  run(@Param('id') id: string) {
    return this.reconciliation.getRun(id);
  }

  @Post('settlements/:orderSn/ack')
  async ack(@Param('orderSn') orderSn: string, @Body() dto: AcknowledgeSettlementDto, @CurrentUser() staff: Actor) {
    await this.reconciliation.acknowledge(orderSn, dto.note, staff.sub);
    return { ok: true };
  }

  @Delete('settlements/:orderSn/ack')
  async unack(@Param('orderSn') orderSn: string, @CurrentUser() staff: Actor) {
    await this.reconciliation.removeAck(orderSn, staff.sub);
    return { ok: true };
  }

  /** Ghi lại trạng thái và tiền của đơn theo Shopee — cùng quyền với đồng bộ đơn (Super Admin). */
  @Post('resync-orders')
  @Roles(StaffRole.SUPER_ADMIN)
  resync(@Body() dto: ResyncOrdersDto, @CurrentUser() staff: Actor) {
    return this.reconciliation.resyncOrders(dto.orderSns, staff.sub);
  }
}
