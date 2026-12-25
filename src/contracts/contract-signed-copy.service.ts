import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  Contract,
  ContractDocument,
  ContractStatus,
  SignedCopy,
  SignedCopyReviewStatus,
} from './schemas/contract.schema';
import { RejectSignatureDto } from './dto/contract.dto';
import { ContractsService, ImportedPdfFile } from './contracts.service';
import { AuditService } from '../audit/audit.service';
import { DocumentStorageService } from '../document-signing/storage/document-storage.service';
import { PdfInspectService } from '../document-signing/pdfjs/pdf-inspect.service';
import { clearSignedCopy, isSigned, markSignedByCopy, saveSignature } from './signing-order';

/**
 * Bản hợp đồng đã ký ngoài hệ thống (ký tay rồi scan). Admin tải bản đủ chữ ký hai bên → cả hai bên
 * chuyển "Đã ký". Khách cũng gửi được bản đã ký, nhưng chỉ có hiệu lực sau khi admin xác nhận —
 * hệ thống không tự kiểm tra được chữ ký trên bản scan.
 */
@Injectable()
export class ContractSignedCopyService {
  constructor(
    @InjectModel(Contract.name)
    private readonly contractModel: Model<ContractDocument>,
    private readonly contractsService: ContractsService,
    private readonly auditService: AuditService,
    private readonly documentStorageService: DocumentStorageService,
    private readonly pdfInspectService: PdfInspectService,
  ) {}

  // ─── Helpers ────────────────────────────────────────────────────────────────

  private async loadContract(id: string): Promise<ContractDocument> {
    const contract = Types.ObjectId.isValid(id) ? await this.contractModel.findById(id).exec() : null;
    if (!contract) throw new NotFoundException('Hợp đồng không tồn tại');
    return contract;
  }

  private assertFinalized(contract: ContractDocument): void {
    if (![ContractStatus.FINAL, ContractStatus.SUCCESS].includes(contract.status)) {
      throw new BadRequestException('Hợp đồng chưa chốt bản chính thức hoặc đã hủy, không thể tải lên bản đã ký');
    }
  }

  private pendingSubmission(contract: ContractDocument) {
    const submission = contract.customerSignedCopy;
    if (submission?.reviewStatus !== SignedCopyReviewStatus.PENDING) {
      throw new BadRequestException('Không có bản đã ký nào của khách đang chờ xác nhận');
    }
    return submission;
  }

  /** Kiểm tra PDF rồi lưu với tên riêng mỗi lần — không ghi đè file cũ */
  private async store(
    contract: ContractDocument,
    file: ImportedPdfFile,
    by: { type: 'staff' | 'user'; id: string },
  ): Promise<SignedCopy> {
    const inspection = await this.pdfInspectService.inspect(file.buffer);
    const now = new Date();
    const stored = await this.documentStorageService.uploadPdf(
      file.buffer,
      `${contract._id.toString()}/signed-copy-${by.type}-${now.getTime()}`,
    );
    return {
      url: stored.url,
      publicId: stored.publicId,
      originalFileName: this.contractsService.decodeFileName(file.originalname),
      fileSize: file.size,
      pageCount: inspection.pageCount,
      sha256: inspection.sha256,
      uploadedAt: now,
      uploadedByType: by.type,
      uploadedBy: by.id,
      confirmedBy: '',
    };
  }

  /** Lưu hợp đồng; không lưu được thì xoá file vừa tải lên */
  private async saveWithFile(contract: ContractDocument, copy: SignedCopy): Promise<void> {
    try {
      await saveSignature(contract);
    } catch (err) {
      await this.documentStorageService.deleteRaw(copy.publicId);
      throw err;
    }
  }

  private audit(
    actorId: string,
    actorType: 'staff' | 'user',
    action: string,
    contract: ContractDocument,
    data: { before?: object; after?: object },
  ) {
    return this.auditService.log({
      actorId,
      actorType,
      action,
      module: 'contracts',
      targetId: contract._id.toString(),
      beforeData: data.before as any,
      afterData: data.after as any,
    });
  }

  private summary(copy?: SignedCopy) {
    return copy && { fileName: copy.originalFileName, sha256: copy.sha256, url: copy.url };
  }

  private async download(contract: ContractDocument, copy: SignedCopy | undefined, suffix: string) {
    if (!copy) throw new NotFoundException('Hợp đồng chưa có bản đã ký tải lên');
    const buffer = await this.documentStorageService.downloadPdf(copy.url);
    return { buffer, filename: `hop-dong-${contract.contractNo.replace(/\//g, '-')}-${suffix}.pdf` };
  }

  // ─── Admin ──────────────────────────────────────────────────────────────────

  /** Tải lên (hoặc thay) bản hợp đồng có đủ chữ ký hai bên → cả hai bên "Đã ký" */
  async upload(id: string, file: ImportedPdfFile, staffId: string) {
    const contract = await this.loadContract(id);
    this.assertFinalized(contract);

    const before = this.summary(contract.signedCopy);
    const copy = await this.store(contract, file, { type: 'staff', id: staffId });
    copy.confirmedAt = copy.uploadedAt;
    copy.confirmedBy = staffId;
    contract.signedCopy = copy;
    markSignedByCopy(contract, staffId, copy.uploadedAt);
    if (contract.customerSignedCopy?.reviewStatus === SignedCopyReviewStatus.PENDING) {
      contract.customerSignedCopy.reviewStatus = SignedCopyReviewStatus.SUPERSEDED;
    }
    await this.saveWithFile(contract, copy);

    await this.audit(staffId, 'staff', 'CONTRACT_SIGNED_COPY_UPLOAD', contract, { before, after: this.summary(copy) });
    return this.contractsService.toAdminResponse(contract);
  }

  /** Gỡ bản tải nhầm — chỉ khi hợp đồng chưa hoàn tất (chưa ghi nhận doanh thu) */
  async remove(id: string, staffId: string) {
    const contract = await this.loadContract(id);
    if (!contract.signedCopy) throw new BadRequestException('Hợp đồng chưa có bản đã ký tải lên');
    if (contract.status !== ContractStatus.FINAL) {
      throw new BadRequestException('Hợp đồng đã hoàn tất hoặc đã hủy, không thể gỡ bản đã ký');
    }
    const before = this.summary(contract.signedCopy);
    clearSignedCopy(contract);
    await saveSignature(contract);

    await this.audit(staffId, 'staff', 'CONTRACT_SIGNED_COPY_REMOVE', contract, { before });
    return this.contractsService.toAdminResponse(contract);
  }

  /** Xác nhận bản khách gửi có đủ chữ ký hai bên → dùng làm bản đã ký của hợp đồng */
  async acceptCustomerCopy(id: string, sha256: string, staffId: string) {
    const contract = await this.loadContract(id);
    this.assertFinalized(contract);
    const submission = this.pendingSubmission(contract);
    if (submission.sha256 !== sha256) {
      throw new ConflictException('Khách vừa gửi file khác — vui lòng tải lại trang và kiểm tra file mới');
    }

    const now = new Date();
    const before = this.summary(contract.signedCopy);
    submission.reviewStatus = SignedCopyReviewStatus.ACCEPTED;
    submission.confirmedAt = now;
    submission.confirmedBy = staffId;
    const { reviewStatus: _status, rejectReason: _reason, ...copy } = contract.toObject().customerSignedCopy!;
    contract.signedCopy = copy as SignedCopy;
    markSignedByCopy(contract, staffId, now);
    await saveSignature(contract);

    await this.audit(staffId, 'staff', 'CONTRACT_SIGNED_COPY_ACCEPT', contract, { before, after: this.summary(copy as SignedCopy) });
    return this.contractsService.toAdminResponse(contract);
  }

  async rejectCustomerCopy(id: string, dto: RejectSignatureDto, staffId: string) {
    const contract = await this.loadContract(id);
    const submission = this.pendingSubmission(contract);
    submission.reviewStatus = SignedCopyReviewStatus.REJECTED;
    submission.rejectReason = dto.reason;
    await saveSignature(contract);

    await this.audit(staffId, 'staff', 'CONTRACT_SIGNED_COPY_REJECT', contract, {
      after: { ...this.summary(submission), reason: dto.reason },
    });
    return this.contractsService.toAdminResponse(contract);
  }

  async getSignedCopy(id: string) {
    const contract = await this.loadContract(id);
    return this.download(contract, contract.signedCopy, 'da-ky-hai-ben');
  }

  async getCustomerCopy(id: string) {
    const contract = await this.loadContract(id);
    return this.download(contract, contract.customerSignedCopy, 'khach-gui');
  }

  // ─── Public (khách qua link bảo mật) ────────────────────────────────────────

  /** Khách gửi bản đã ký — chờ admin xác nhận, chưa đổi trạng thái chữ ký */
  async submitByCustomer(token: string, jwt: string | undefined, file: ImportedPdfFile) {
    const contract = await this.contractsService.resolvePublicAccess(token, jwt);
    this.assertFinalized(contract);
    if (
      contract.signedCopy ||
      contract.offlineSigned ||
      (isSigned(contract.partyASignature) && isSigned(contract.partyBSignature))
    ) {
      throw new BadRequestException('Hợp đồng đã có đủ chữ ký hai bên, không cần gửi thêm');
    }

    const userId = contract.userId?.toString() ?? 'unknown';
    const before = this.summary(contract.customerSignedCopy);
    const copy = await this.store(contract, file, { type: 'user', id: userId });
    contract.customerSignedCopy = { ...copy, reviewStatus: SignedCopyReviewStatus.PENDING, rejectReason: '' };
    await this.saveWithFile(contract, copy);

    await this.audit(userId, 'user', 'CONTRACT_SIGNED_COPY_SUBMIT', contract, { before, after: this.summary(copy) });
    return this.contractsService.toPublicView(contract);
  }
}
