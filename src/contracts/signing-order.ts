import { BadRequestException, ConflictException } from '@nestjs/common';
import { Error as MongooseError } from 'mongoose';
import { Contract, ContractDocument, PartySignatureStatus, SignatureMode } from './schemas/contract.schema';
import { PadesSignatureInfo } from '../document-signing/pades/pades.types';
import type { PadesSignService, SignatureAppearance } from '../document-signing/pades/pades-sign.service';
import type { PadesVerifyService } from '../document-signing/pades/pades-verify.service';
import type { SignaturePlacementService } from '../document-signing/pades/signature-placement.service';
import type { TamperCheckService } from '../document-signing/pades/tamper-check.service';

/**
 * Quy tắc ký dùng chung cho hợp đồng và phụ lục. Hai bên ký theo THỨ TỰ NÀO CŨNG ĐƯỢC: ai ký sau
 * thì ký chồng lên bản PDF mới nhất (đã có chữ ký của người ký trước).
 *
 * Ngoại lệ: khách vẽ tay / nhập tên SAU khi Bên B đã ký số thì chữ ký chỉ lưu thành bản ghi riêng,
 * không chèn vào PDF — sửa nội dung file lúc đó làm chữ ký số của Bên B bị báo "đã thay đổi".
 */
type Signable = Pick<Contract, 'unsignedPdfUrl' | 'partyASignature' | 'partyBSignature'>;

export function isSigned(signature?: { status?: PartySignatureStatus }): boolean {
  return signature?.status === PartySignatureStatus.VERIFIED;
}

/** Bản PDF mới nhất: của bên ký sau cùng → bên ký trước → bản gốc chưa ký */
export function latestPdfUrl({ unsignedPdfUrl, partyASignature: a, partyBSignature: b }: Signable): string | undefined {
  const byA = isSigned(a) ? a.signedPdfUrl : undefined;
  const byB = isSigned(b) ? b.signedPdfUrl : undefined;
  if (byA && byB) return b.includesPartyA ? byB : byA;
  return byA || byB || unsignedPdfUrl;
}

/** Như latestPdfUrl nhưng chỉ khi file có ít nhất 1 chữ ký SỐ (ảnh chữ ký của khách không tính) */
export function latestDigitallySignedUrl(doc: Signable): string | undefined {
  const { partyASignature: a, partyBSignature: b } = doc;
  const digital =
    (isSigned(b) && !!b.signedPdfUrl) || (isSigned(a) && a.mode === SignatureMode.PKI && !!a.signedPdfUrl);
  return digital ? latestPdfUrl(doc) : undefined;
}

/** File Bên B phải ký lên đã có chữ ký của khách hay chưa */
export function partyASignedInPdf(doc: Signable): boolean {
  return isSigned(doc.partyASignature) && !!doc.partyASignature.signedPdfUrl;
}

export const RESIGN_AFTER_PARTY_A_REJECTED =
  'Chữ ký Bên A trong file này đã bị từ chối — Bên B cần ký lại trên bản PDF mới';

/** Chèn chữ ký vẽ tay / nhập tên của khách vào ô "ĐẠI DIỆN BÊN A" của PDF chưa có chữ ký Bên B */
export async function stampPartyASignature(params: {
  unsignedPdf: Buffer;
  png: Buffer;
  signerName: string;
  signedAt: Date;
  placement: SignaturePlacementService;
  padesSign: PadesSignService;
}): Promise<Buffer> {
  const appearance: SignatureAppearance = await params.placement.resolve(params.unsignedPdf, 'A');
  return params.padesSign.stampSignatureImage(params.unsignedPdf, {
    png: params.png,
    signerName: params.signerName,
    signedAt: params.signedAt,
    appearance,
  });
}

const sameSignature = (x: PadesSignatureInfo, y: PadesSignatureInfo) =>
  x.rawCertPem === y.rawCertPem && x.signingTime?.getTime() === y.signingTime?.getTime();

/**
 * Kiểm tra file vừa ký là bản ký chồng lên đúng `latest` (không sửa nội dung, không thiếu chữ ký của
 * bên kia) và trả về chữ ký mới nhất. Tính hợp lệ mật mã của chữ ký đó do nơi gọi xử lý.
 */
export async function findNewSignature(params: {
  latest: Buffer;
  uploaded: Buffer;
  otherParty: 'A' | 'B';
  tamperCheck: TamperCheckService;
  padesVerify: PadesVerifyService;
}): Promise<PadesSignatureInfo> {
  const { latest, uploaded, otherParty, tamperCheck, padesVerify } = params;
  await tamperCheck.assertIncrementalOnly(latest, uploaded);

  const before = padesVerify.verify(latest);
  const after = padesVerify.verify(uploaded);
  if (before.some((old) => !after.some((sig) => sameSignature(old, sig)))) {
    throw new BadRequestException(
      `File tải lên thiếu chữ ký số của Bên ${otherParty} — vui lòng tải lại bản PDF mới nhất từ hệ thống rồi ký lại`,
    );
  }
  if (after.length <= before.length) {
    throw new BadRequestException(
      'Không tìm thấy chữ ký số mới trong file tải lên — vui lòng ký trên đúng file đã tải từ hệ thống',
    );
  }
  return after[after.length - 1];
}

/**
 * Lưu thay đổi về chữ ký, chỉ khi hợp đồng chưa bị ai sửa từ lúc đọc ra. Hai bên ký cùng lúc thì cả
 * hai đều ký trên bản chưa có chữ ký của nhau — phải có một bên ký lại.
 */
export async function saveSignature(contract: ContractDocument): Promise<void> {
  contract.increment(); // buộc mongoose so khớp __v khi ghi
  try {
    await contract.save();
  } catch (err) {
    if (err instanceof MongooseError.VersionError) {
      throw new ConflictException('Hợp đồng vừa được cập nhật (có thể bên kia vừa ký) — vui lòng tải lại trang rồi ký lại');
    }
    throw err;
  }
}
