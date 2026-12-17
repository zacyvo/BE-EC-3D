import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles, StaffRole } from '../auth/decorators/roles.decorator';
import { JwtStaffGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import {
  CreateTaxAdjustmentDto,
  CreateTaxDeclarationDto,
  SubmitTaxDeclarationDto,
  TaxPaymentDto,
  TaxResultDto,
  TaxYearQueryDto,
  UpdateTaxDeclarationDto,
  UpdateTaxSettingDto,
} from './dto/tax.dto';
import { buildDeclarationWorkbook, workbookFilename } from './tax-excel.util';
import { vnParts } from './tax-period.util';
import { TAX_OPTIONS, TaxService } from './tax.service';

type Actor = { sub: string };

@Controller('admin/tax')
@UseGuards(JwtStaffGuard, RolesGuard)
@Roles(StaffRole.SUPER_ADMIN, StaffRole.ADMIN)
export class TaxController {
  constructor(private readonly tax: TaxService) {}

  @Get('overview')
  overview(@Query() query: TaxYearQueryDto) {
    return this.tax.overview(query.year ?? vnParts(new Date()).year);
  }

  @Get('settings')
  async settings() {
    return { settings: await this.tax.getSettings(), options: TAX_OPTIONS };
  }

  @Put('settings')
  updateSettings(@Body() dto: UpdateTaxSettingDto, @CurrentUser() staff: Actor) {
    return this.tax.updateSettings(dto, staff.sub);
  }

  @Post('declarations')
  async create(@Body() dto: CreateTaxDeclarationDto, @CurrentUser() staff: Actor) {
    const { declaration } = await this.tax.createDeclaration(dto.periodKey, staff.sub);
    return { _id: declaration._id };
  }

  @Get('declarations/:id')
  findOne(@Param('id') id: string) {
    return this.tax.getDeclaration(id);
  }

  @Get('declarations/:id/ledger')
  ledger(@Param('id') id: string) {
    return this.tax.getLedger(id);
  }

  @Get('declarations/:id/excel')
  async excel(@Param('id') id: string, @Res() res: Response) {
    const [declaration, ledger] = await Promise.all([this.tax.getDeclaration(id), this.tax.getLedger(id)]);
    const buffer = buildDeclarationWorkbook(declaration, ledger);
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${workbookFilename(declaration)}"`,
      'Content-Length': String(buffer.length),
    });
    res.send(buffer);
  }

  @Patch('declarations/:id')
  async update(@Param('id') id: string, @Body() dto: UpdateTaxDeclarationDto, @CurrentUser() staff: Actor) {
    await this.tax.updateDraft(id, dto, staff.sub);
    return this.tax.getDeclaration(id);
  }

  @Delete('declarations/:id')
  async remove(@Param('id') id: string, @CurrentUser() staff: Actor) {
    await this.tax.deleteDraft(id, staff.sub);
    return { ok: true };
  }

  @Post('declarations/:id/recalculate')
  @HttpCode(200)
  async recalculate(@Param('id') id: string, @CurrentUser() staff: Actor) {
    await this.tax.recalculate(id, staff.sub);
    return this.tax.getDeclaration(id);
  }

  @Post('declarations/:id/adjustments')
  async addAdjustment(@Param('id') id: string, @Body() dto: CreateTaxAdjustmentDto, @CurrentUser() staff: Actor) {
    await this.tax.addAdjustment(id, dto, staff.sub);
    return this.tax.getDeclaration(id);
  }

  @Delete('declarations/:id/adjustments/:adjustmentId')
  async removeAdjustment(
    @Param('id') id: string,
    @Param('adjustmentId') adjustmentId: string,
    @CurrentUser() staff: Actor,
  ) {
    await this.tax.removeAdjustment(id, adjustmentId, staff.sub);
    return this.tax.getDeclaration(id);
  }

  @Post('declarations/:id/submit')
  @HttpCode(200)
  async submit(@Param('id') id: string, @Body() dto: SubmitTaxDeclarationDto, @CurrentUser() staff: Actor) {
    await this.tax.submit(id, dto, staff.sub);
    return this.tax.getDeclaration(id);
  }

  @Post('declarations/:id/result')
  @HttpCode(200)
  async result(@Param('id') id: string, @Body() dto: TaxResultDto, @CurrentUser() staff: Actor) {
    await this.tax.setResult(id, dto, staff.sub);
    return this.tax.getDeclaration(id);
  }

  @Post('declarations/:id/reopen')
  @HttpCode(200)
  async reopen(@Param('id') id: string, @CurrentUser() staff: Actor) {
    await this.tax.reopen(id, staff.sub);
    return this.tax.getDeclaration(id);
  }

  @Post('declarations/:id/amend')
  async amend(@Param('id') id: string, @CurrentUser() staff: Actor) {
    const { _id } = await this.tax.amend(id, staff.sub);
    return { _id };
  }

  @Post('declarations/:id/payment')
  @HttpCode(200)
  async payment(@Param('id') id: string, @Body() dto: TaxPaymentDto, @CurrentUser() staff: Actor) {
    await this.tax.recordPayment(id, dto, staff.sub);
    return this.tax.getDeclaration(id);
  }
}
