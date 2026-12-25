import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Post,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { ContractSignedCopyService } from './contract-signed-copy.service';
import { AcceptCustomerSignedCopyDto, RejectSignatureDto } from './dto/contract.dto';
import { PDF_UPLOAD_OPTIONS } from './contracts.controller';
import { sendPdf } from './contract-addenda.controller';
import { JwtStaffGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles, StaffRole } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';

const FILE_REQUIRED = 'Vui lòng chọn file PDF hợp đồng đã ký';

/** Bản hợp đồng đã ký ngoài hệ thống — xem ContractSignedCopyService */
@Controller('admin/contracts/:id/signed-copy')
@UseGuards(JwtStaffGuard, RolesGuard)
export class AdminContractSignedCopyController {
  constructor(private readonly service: ContractSignedCopyService) {}

  @Post()
  @Roles(StaffRole.SUPER_ADMIN, StaffRole.ADMIN)
  @UseInterceptors(FileInterceptor('file', PDF_UPLOAD_OPTIONS))
  upload(
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() staff: { sub: string },
  ) {
    if (!file) throw new BadRequestException(FILE_REQUIRED);
    return this.service.upload(id, file, staff.sub);
  }

  @Get()
  @Roles(StaffRole.SUPER_ADMIN, StaffRole.ADMIN, StaffRole.CS, StaffRole.SELLER)
  async download(@Param('id') id: string, @Res() res: Response) {
    sendPdf(res, await this.service.getSignedCopy(id), 'attachment');
  }

  @Delete()
  @Roles(StaffRole.SUPER_ADMIN, StaffRole.ADMIN)
  remove(@Param('id') id: string, @CurrentUser() staff: { sub: string }) {
    return this.service.remove(id, staff.sub);
  }

  /** File khách gửi qua link hợp đồng */
  @Get('customer')
  @Roles(StaffRole.SUPER_ADMIN, StaffRole.ADMIN, StaffRole.CS, StaffRole.SELLER)
  async downloadCustomer(@Param('id') id: string, @Res() res: Response) {
    sendPdf(res, await this.service.getCustomerCopy(id), 'attachment');
  }

  @Post('customer/accept')
  @Roles(StaffRole.SUPER_ADMIN, StaffRole.ADMIN)
  accept(
    @Param('id') id: string,
    @Body() dto: AcceptCustomerSignedCopyDto,
    @CurrentUser() staff: { sub: string },
  ) {
    return this.service.acceptCustomerCopy(id, dto.sha256, staff.sub);
  }

  @Post('customer/reject')
  @Roles(StaffRole.SUPER_ADMIN, StaffRole.ADMIN)
  reject(@Param('id') id: string, @Body() dto: RejectSignatureDto, @CurrentUser() staff: { sub: string }) {
    return this.service.rejectCustomerCopy(id, dto, staff.sub);
  }
}

@Controller('contracts/public/:token/signed-copy')
export class PublicContractSignedCopyController {
  constructor(private readonly service: ContractSignedCopyService) {}

  @Post()
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @UseInterceptors(FileInterceptor('file', PDF_UPLOAD_OPTIONS))
  submit(
    @Param('token') token: string,
    @Headers('x-contract-access') accessJwt: string | undefined,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file) throw new BadRequestException(FILE_REQUIRED);
    return this.service.submitByCustomer(token, accessJwt, file);
  }
}
