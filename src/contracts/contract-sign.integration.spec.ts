import { BadRequestException, ConflictException, Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import mongoose, { Connection, Model, Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  Contract,
  ContractDocument,
  ContractSchema,
  ContractStatus,
  PartySignMethod,
  PartySignatureStatus,
  SignatureMode,
  SimpleSignatureMethod,
} from './schemas/contract.schema';
import { ContractsService } from './contracts.service';
import { SignCertSource, SignContractDto, SubmitSimpleSignatureDto } from './dto/contract.dto';
import { PdfGenerationService } from '../document-signing/pdf-generation/pdf-generation.service';
import { loadPkcs12 } from '../document-signing/pades/pkcs12';
import { PadesSignService } from '../document-signing/pades/pades-sign.service';
import { PadesVerifyService } from '../document-signing/pades/pades-verify.service';
import { SignaturePlacementService } from '../document-signing/pades/signature-placement.service';
import { SigningCredentialsService } from '../document-signing/pades/signing-credentials.service';
import { TamperCheckService } from '../document-signing/pades/tamper-check.service';
import { makeTestP12, useBundledFontsIfMissing } from '../document-signing/testing/test-pki';
import { makeTestPng } from '../document-signing/testing/test-png';

/**
 * Bên B ký số trực tiếp trên hệ thống — MongoDB in-memory + bộ ký / xác thực PAdES THẬT, chỉ mock
 * Cloudinary (lưu file trong Map) và StaffService.
 * Chạy: NODE_OPTIONS=--experimental-vm-modules npx jest contract-sign (pdfjs-dist là ESM-only).
 */
jest.setTimeout(120_000);

const staffId = new Types.ObjectId().toString();
const UNSIGNED_URL = 'mem://unsigned';
const P12_PASSWORD = 'p12-secret';

let mongod: MongoMemoryServer;
let conn: Connection;
let ContractModel: Model<ContractDocument>;
let unsignedPdf: Buffer;
let uploadP12: Buffer;
let serverP12: Buffer;

function build(opts: { serverP12?: Buffer; staffPasswordOk?: boolean } = {}) {
  const files = new Map<string, Buffer>([[UNSIGNED_URL, unsignedPdf]]);
  const storage = {
    downloadPdf: jest.fn(async (url: string) => {
      const buf = files.get(url);
      if (!buf) throw new Error(`missing ${url}`);
      return buf;
    }),
    uploadPdf: jest.fn(async (buf: Buffer, publicId: string) => {
      files.set(`mem://${publicId}`, buf);
      return { url: `mem://${publicId}`, publicId };
    }),
    uploadSignatureImage: jest.fn(async (_buf: Buffer, publicId: string) => `mem://${publicId}.png`),
  };
  const env: Record<string, string | undefined> = {
    CONTRACT_SIGNING_P12_BASE64: opts.serverP12?.toString('base64'),
    CONTRACT_SIGNING_P12_PASSWORD: P12_PASSWORD,
  };
  const config = { get: (k: string, d?: string) => env[k] ?? d } as unknown as ConfigService;
  const staff = { verifyPassword: jest.fn(async () => opts.staffPasswordOk ?? true) };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const service = new ContractsService(
    ContractModel,
    {} as never,
    {} as never,
    {} as never,
    staff as never,
    audit as never,
    {} as never,
    config,
    {} as never,
    storage as never,
    new PadesVerifyService(),
    new TamperCheckService(),
    {} as never,
    new PadesSignService(),
    new SignaturePlacementService(),
    new SigningCredentialsService(config),
  );
  return { service, files, staff, audit };
}

async function seed(status = ContractStatus.FINAL) {
  return ContractModel.create({
    contractNo: `${Math.floor(Math.random() * 9999)}/HĐ-2026`,
    status,
    userId: new Types.ObjectId(),
    userPhone: '0912345678',
    accessToken: new Types.ObjectId().toString(),
    securityCode: 'ABCDEFGH',
    createdBy: new Types.ObjectId(staffId),
    unsignedPdfUrl: UNSIGNED_URL,
    signPlace: 'TP. Hồ Chí Minh',
  });
}

const uploadDto = (patch: Partial<SignContractDto> = {}): SignContractDto =>
  ({ certSource: SignCertSource.UPLOAD, certPassword: P12_PASSWORD, ...patch }) as SignContractDto;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: process.env.MONGOMS_VERSION ?? '5.0.19' } });
  conn = await mongoose.createConnection(mongod.getUri()).asPromise();
  ContractModel = conn.model(Contract.name, ContractSchema) as unknown as Model<ContractDocument>;
  await ContractModel.init();

  useBundledFontsIfMissing();
  unsignedPdf = await new PdfGenerationService().generateContractPdf({
    template: 'DEFAULT',
    contractNo: '0001/HĐ-2026',
    items: [{ productCode: 'A1', productName: 'Đèn 3D', quantity: 1, unitPrice: 100_000, subtotal: 100_000 }],
    totalAmount: 100_000,
    partyA: { name: 'Nguyễn Văn A', representative: 'Nguyễn Văn A' },
    partyB: { name: 'Luxe Glow', representative: 'Quách Phương Thanh Trúc' },
    signPlace: 'TP. Hồ Chí Minh',
    technicalRequirements: '',
    paymentSchedule: [{ percent: 100, timing: 'ngay' }],
    bankAccountNumber: '1',
    bankName: 'VPBANK',
    bankAccountHolder: 'LUXE GLOW',
    deliveryAddress: 'Q1',
  } as never);
  uploadP12 = makeTestP12('QUÁCH PHƯƠNG THANH TRÚC', P12_PASSWORD);
  serverP12 = makeTestP12('HỘ KINH DOANH LUXE GLOW', P12_PASSWORD);
});

afterAll(async () => {
  await conn?.close();
  await mongod?.stop();
});

beforeEach(async () => {
  await ContractModel.deleteMany({});
  for (const level of ['log', 'warn', 'error'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  }
});

afterEach(() => jest.restoreAllMocks());

describe('signPartyBInSystem — chứng thư tải lên', () => {
  it('ký thành công → VERIFIED, lưu bản đã ký, ghi audit; xuất PDF đã ký trả đúng file', async () => {
    const { service, files, audit } = build();
    const c = await seed();

    const res = await service.signPartyBInSystem(c._id.toString(), uploadDto(), uploadP12, staffId);

    expect(res.partyBSignature).toMatchObject({
      status: PartySignatureStatus.VERIFIED,
      signMethod: PartySignMethod.SYSTEM_UPLOADED_CERT,
      signerCertCN: 'QUÁCH PHƯƠNG THANH TRÚC',
      uploadedBy: staffId,
    });
    const stored = files.get(res.partyBSignature.signedPdfUrl!)!;
    expect(stored.subarray(0, unsignedPdf.length).equals(unsignedPdf)).toBe(true);
    const [sig] = new PadesVerifyService().verify(stored);
    expect(sig.digestValid && sig.signatureValid && sig.coversToEndOfFile).toBe(true);
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'CONTRACT_PARTY_B_SIGNED_IN_SYSTEM' }),
    );

    const exported = await service.getSignedPdfBuffer(c._id.toString());
    expect(exported.buffer.equals(stored)).toBe(true);
    expect(exported.filename).toMatch(/da-ky-so\.pdf$/);
  });

  it('không cho ký đè khi đã có chữ ký Bên B hợp lệ', async () => {
    const { service } = build();
    const c = await seed();
    await service.signPartyBInSystem(c._id.toString(), uploadDto(), uploadP12, staffId);

    await expect(
      service.signPartyBInSystem(c._id.toString(), uploadDto(), uploadP12, staffId),
    ).rejects.toThrow('không thể ghi đè');
  });

  it('sai mật khẩu chứng thư → 400, hợp đồng vẫn chưa ký', async () => {
    const { service } = build();
    const c = await seed();

    await expect(
      service.signPartyBInSystem(c._id.toString(), uploadDto({ certPassword: 'sai' }), uploadP12, staffId),
    ).rejects.toThrow('Mật khẩu chứng thư số không đúng');
    expect((await ContractModel.findById(c._id))!.partyBSignature.status).toBe(PartySignatureStatus.PENDING);
  });

  it('thiếu file chứng thư → 400', async () => {
    const { service } = build();
    const c = await seed();
    await expect(service.signPartyBInSystem(c._id.toString(), uploadDto(), undefined, staffId)).rejects.toThrow(
      BadRequestException,
    );
  });

  it('chứng thư đã hết hạn → từ chối ký', async () => {
    const { service } = build();
    const c = await seed();
    const expired = makeTestP12('X', P12_PASSWORD, {
      notBefore: new Date('2020-01-01'),
      notAfter: new Date('2021-01-01'),
    });
    await expect(service.signPartyBInSystem(c._id.toString(), uploadDto(), expired, staffId)).rejects.toThrow(
      'đã hết hạn',
    );
  });

  it.each([ContractStatus.DRAFT, ContractStatus.CLOSED])('trạng thái %s → không cho ký', async (status) => {
    const { service } = build();
    const c = await seed(status);
    await expect(
      service.signPartyBInSystem(c._id.toString(), uploadDto(), uploadP12, staffId),
    ).rejects.toThrow(BadRequestException);
  });
});

describe('signPartyBInSystem — chứng thư cấu hình trên server', () => {
  it('chưa cấu hình → báo lỗi, signing-config trả null', async () => {
    const { service } = build();
    const c = await seed();
    expect(service.getSigningConfig().serverCertificate).toBeNull();
    await expect(
      service.signPartyBInSystem(c._id.toString(), { certSource: SignCertSource.SERVER, staffPassword: 'x' } as SignContractDto, undefined, staffId),
    ).rejects.toThrow('chưa cấu hình chứng thư số');
  });

  it('sai mật khẩu tài khoản admin → 400 (không phải 401)', async () => {
    const { service } = build({ serverP12, staffPasswordOk: false });
    const c = await seed();
    await expect(
      service.signPartyBInSystem(c._id.toString(), { certSource: SignCertSource.SERVER, staffPassword: 'x' } as SignContractDto, undefined, staffId),
    ).rejects.toThrow('Mật khẩu tài khoản không đúng');
  });

  it('đúng mật khẩu → ký bằng chứng thư server', async () => {
    const { service, staff } = build({ serverP12 });
    const c = await seed();
    expect(service.getSigningConfig().serverCertificate).toMatchObject({
      subjectCN: 'HỘ KINH DOANH LUXE GLOW',
      currentlyValid: true,
    });

    const res = await service.signPartyBInSystem(
      c._id.toString(),
      { certSource: SignCertSource.SERVER, staffPassword: 'admin-pass', visible: false } as SignContractDto,
      undefined,
      staffId,
    );
    expect(staff.verifyPassword).toHaveBeenCalledWith(staffId, 'admin-pass');
    expect(res.partyBSignature).toMatchObject({
      status: PartySignatureStatus.VERIFIED,
      signMethod: PartySignMethod.SYSTEM_SERVER_CERT,
      signerCertCN: 'HỘ KINH DOANH LUXE GLOW',
    });
  });
});

describe('getSignedPdfBuffer', () => {
  it('chưa ký → 404', async () => {
    const { service } = build();
    const c = await seed();
    await expect(service.getSignedPdfBuffer(c._id.toString())).rejects.toThrow('chưa có bản PDF đã ký số');
  });
});

describe('Bên A ký trên trang khách', () => {
  const SIGNATURE_PNG = `data:image/png;base64,${makeTestPng().toString('base64')}`;

  /** Hợp đồng FINAL, khách đã qua bước xác thực SĐT + mã (bỏ qua JWT) */
  async function setup({ partyBSigned = true } = {}) {
    const ctx = build();
    const c = await seed();
    const id = c._id.toString();
    if (partyBSigned) await ctx.service.signPartyBInSystem(id, uploadDto(), uploadP12, staffId);
    jest
      .spyOn(ctx.service as any, 'resolveAuthorized')
      .mockImplementation(() => ContractModel.findById(id).exec());
    const signSimple = (method?: SimpleSignatureMethod) =>
      ctx.service.submitPartyASimpleSignature(
        't',
        'jwt',
        { canvasImageBase64: SIGNATURE_PNG, confirmedName: 'Nguyễn Văn A', method },
        '1.2.3.4',
        'jest',
      );
    return { ...ctx, id, signSimple };
  }

  it('Bên B đã ký → khách xem / tải đúng file Bên B đã ký, kể cả sau khi khách vẽ chữ ký', async () => {
    const { service, id, signSimple } = await setup();
    const signedByB = (await service.getPartyBSignedPdfBuffer(id)).buffer;
    expect((await service.getPublicDocumentView('t', 'jwt')).buffer.equals(signedByB)).toBe(true);
    await signSimple();
    expect((await service.getPublicDocumentView('t', 'jwt')).buffer.equals(signedByB)).toBe(true);
  });

  it('USB token: tải file → ký chồng trên máy → tải lên → VERIFIED', async () => {
    const { service, id } = await setup();
    const { buffer } = await service.getDocumentToSign('t', 'jwt');
    const signed = await new PadesSignService().sign(buffer, {
      credentials: loadPkcs12(makeTestP12('NGUYỄN VĂN A', P12_PASSWORD), P12_PASSWORD),
      appearance: null,
    });

    const res = await service.uploadPartyASigned('t', 'jwt', signed);

    expect(res.partyASignature).toMatchObject({
      status: PartySignatureStatus.VERIFIED,
      mode: SignatureMode.PKI,
      signerCertCN: 'NGUYỄN VĂN A',
    });
    expect((await service.getSignedPdfBuffer(id)).buffer.equals(signed)).toBe(true);
  });

  it('USB token: tải lên lại file chưa ký → từ chối', async () => {
    const { service } = await setup();
    const { buffer } = await service.getDocumentToSign('t', 'jwt');
    await expect(service.uploadPartyASigned('t', 'jwt', buffer)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('nhập tên: lưu method TYPED, trả về cho khách và ghi audit', async () => {
    const { signSimple, id, audit } = await setup();
    const res = await signSimple(SimpleSignatureMethod.TYPED);

    expect(res.partyASignature).toMatchObject({
      status: PartySignatureStatus.VERIFIED,
      mode: SignatureMode.SIMPLE,
      simpleSignature: { method: 'TYPED', confirmedName: 'Nguyễn Văn A' },
    });
    expect((await ContractModel.findById(id))!.partyASignature.simpleSignature!.method).toBe('TYPED');
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'CONTRACT_PARTY_A_SIGNED_SIMPLE',
        afterData: expect.objectContaining({ method: 'TYPED' }),
      }),
    );
  });

  it('vẽ tay: không gửi method → DRAWN; bản ghi cũ chưa có field cũng đọc là DRAWN', async () => {
    const { service, signSimple, id } = await setup();
    const res = await signSimple();
    expect(res.partyASignature.simpleSignature.method).toBe('DRAWN');

    await ContractModel.collection.updateOne(
      { _id: new Types.ObjectId(id) },
      { $unset: { 'partyASignature.simpleSignature.method': '' } },
    );
    expect((await service.getPublicContract('t', 'jwt')).partyASignature.simpleSignature.method).toBe('DRAWN');
  });

  it('không ký đè', async () => {
    const { signSimple } = await setup();
    await signSimple(SimpleSignatureMethod.TYPED);
    await expect(signSimple()).rejects.toThrow('không thể ghi đè');
  });

  it('DTO: nhận DRAWN / TYPED / bỏ trống, từ chối giá trị khác', async () => {
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    const run = (extra: object) =>
      pipe.transform(
        { canvasImageBase64: SIGNATURE_PNG, confirmedName: 'A', ...extra },
        { type: 'body', metatype: SubmitSimpleSignatureDto },
      );
    await expect(run({})).resolves.toBeDefined();
    await expect(run({ method: 'DRAWN' })).resolves.toMatchObject({ method: 'DRAWN' });
    await expect(run({ method: 'TYPED' })).resolves.toMatchObject({ method: 'TYPED' });
    await expect(run({ method: 'STAMP' })).rejects.toBeInstanceOf(BadRequestException);
  });

  // ─── Thứ tự ký tuỳ ý ───────────────────────────────────────────────────────

  const signAs = (cn: string, pdf: Buffer) =>
    new PadesSignService().sign(pdf, {
      credentials: loadPkcs12(makeTestP12(cn, P12_PASSWORD), P12_PASSWORD),
      appearance: null,
    });
  const signB = (ctx: { service: ContractsService; id: string }) =>
    ctx.service.signPartyBInSystem(ctx.id, uploadDto(), uploadP12, staffId);
  const startsWith = (file: Buffer, prefix: Buffer) => file.subarray(0, prefix.length).equals(prefix);

  describe('khách ký trước Luxe Glow', () => {
    it.each([SimpleSignatureMethod.DRAWN, SimpleSignatureMethod.TYPED])(
      '%s: chèn vào PDF, Bên B ký số lên đúng bản đó, bản xuất có cả hai',
      async (method) => {
        const ctx = await setup({ partyBSigned: false });
        const { service, files, id } = ctx;
        await ctx.signSimple(method);

        const a = (await ContractModel.findById(id))!.partyASignature;
        const stamped = files.get(a.signedPdfUrl!)!;
        expect(startsWith(stamped, unsignedPdf)).toBe(true);
        // Chưa có chữ ký số nào → chưa xuất "PDF đã ký số", nhưng khách xem được bản mới
        await expect(service.getSignedPdfBuffer(id)).rejects.toThrow('chưa có bản PDF đã ký số');
        expect((await service.getPublicDocumentView('t', 'jwt')).buffer.equals(stamped)).toBe(true);

        const res = await signB(ctx);
        expect(res.partyBSignature).toMatchObject({ status: 'VERIFIED', includesPartyA: true });
        expect(res.missingSignatures).toEqual([]);
        const exported = (await service.getSignedPdfBuffer(id)).buffer;
        expect(startsWith(exported, stamped)).toBe(true);
        expect(new PadesVerifyService().verify(exported)).toMatchObject([
          { digestValid: true, signatureValid: true, coversToEndOfFile: true },
        ]);
        expect((await service.getPublicDocumentView('t', 'jwt')).buffer.equals(exported)).toBe(true);
      },
    );

    it('USB token cả hai bên: Bên B tải đúng bản khách đã ký, hai chữ ký số đều hợp lệ', async () => {
      const ctx = await setup({ partyBSigned: false });
      const { service, id } = ctx;
      const byA = await signAs('NGUYỄN VĂN A', (await service.getDocumentToSign('t', 'jwt')).buffer);
      await service.uploadPartyASigned('t', 'jwt', byA);

      const forB = await service.getUnsignedPdfBuffer(id);
      expect(forB.buffer.equals(byA)).toBe(true);
      expect(forB.filename).toMatch(/khach-da-ky\.pdf$/);
      const byB = await signAs('LUXE GLOW', forB.buffer);
      const res = await service.uploadPartyBSigned(id, byB, staffId);

      expect(res.partyBSignature.includesPartyA).toBe(true);
      const exported = (await service.getSignedPdfBuffer(id)).buffer;
      expect(exported.equals(byB)).toBe(true);
      const sigs = new PadesVerifyService().verify(exported);
      expect(sigs.map((s) => s.signerCertCN)).toEqual(['NGUYỄN VĂN A', 'LUXE GLOW']);
      expect(sigs.every((s) => s.digestValid && s.signatureValid)).toBe(true);
      // Đã ký đủ → "PDF chưa ký" lại là bản gốc
      expect((await service.getUnsignedPdfBuffer(id)).buffer.equals(unsignedPdf)).toBe(true);
    });

    it('Bên B ký trên file cũ (tải trước khi khách ký) → từ chối, không mất chữ ký khách', async () => {
      const drawn = await setup({ partyBSigned: false });
      const oldFile = await signAs('LUXE GLOW', (await drawn.service.getUnsignedPdfBuffer(drawn.id)).buffer);
      await drawn.signSimple();
      await expect(drawn.service.uploadPartyBSigned(drawn.id, oldFile, staffId)).rejects.toThrow('tải lại file từ hệ thống');

      const usb = await setup({ partyBSigned: false });
      await usb.service.uploadPartyASigned('t', 'jwt', await signAs('NGUYỄN VĂN A', unsignedPdf));
      const oldSignedTwice = await signAs('LUXE GLOW', await signAs('LUXE GLOW', unsignedPdf));
      await expect(usb.service.uploadPartyBSigned(usb.id, oldSignedTwice, staffId)).rejects.toThrow('thiếu chữ ký số của Bên A');
      expect((await ContractModel.findById(usb.id))!.partyBSignature?.status ?? 'PENDING').toBe('PENDING');
    });

    it('admin từ chối chữ ký khách sau khi Bên B đã ký lên → cả hai phải ký lại', async () => {
      const ctx = await setup({ partyBSigned: false });
      await ctx.signSimple();
      await signB(ctx);
      const rejected = await ctx.service.rejectPartyASignature(ctx.id, { reason: 'Ký nhầm tên' }, staffId);
      expect(rejected.partyASignature).toMatchObject({ status: 'REJECTED', rejectReason: 'Ký nhầm tên' });
      expect(rejected.partyBSignature.status).toBe('REJECTED');
      expect((await ctx.service.getDocumentToSign('t', 'jwt')).buffer.equals(unsignedPdf)).toBe(true);

      await ctx.signSimple(SimpleSignatureMethod.TYPED);
      expect((await signB(ctx)).missingSignatures).toEqual([]);
    });
  });

  describe('Luxe Glow ký trước khách', () => {
    it('vẽ tay / nhập tên: không đụng file đã ký số của Bên B', async () => {
      const { service, signSimple, id, files } = await setup();
      const before = (await service.getSignedPdfBuffer(id)).buffer;
      await signSimple(SimpleSignatureMethod.TYPED);
      const c = (await ContractModel.findById(id))!;
      expect(c.partyASignature.signedPdfUrl).toBeUndefined();
      expect((await service.getSignedPdfBuffer(id)).buffer.equals(before)).toBe(true);
      expect([...files.keys()].some((k) => k.includes('stamped'))).toBe(false);
    });

    it('khách từ chối bị gỡ → chữ ký Bên B giữ nguyên', async () => {
      const { service, signSimple, id } = await setup();
      await signSimple();
      const res = await service.rejectPartyASignature(id, { reason: 'x' }, staffId);
      expect(res.partyBSignature.status).toBe('VERIFIED');
    });

    it('khách ký USB trên file tải trước khi Bên B ký → từ chối', async () => {
      const ctx = await setup({ partyBSigned: false });
      const twice = await signAs('NGUYỄN VĂN A', await signAs('NGUYỄN VĂN A', unsignedPdf));
      await signB(ctx);
      await expect(ctx.service.uploadPartyASigned('t', 'jwt', twice)).rejects.toThrow('thiếu chữ ký số của Bên B');
    });
  });

  it('hai bên bấm ký cùng lúc → chỉ một bên được ghi nhận, bên kia được báo ký lại', async () => {
    const ctx = await setup({ partyBSigned: false });
    const results = await Promise.allSettled([ctx.signSimple(), signB(ctx)]);
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(failed).toHaveLength(1);
    expect(failed[0].reason).toBeInstanceOf(ConflictException);

    const c = (await ContractModel.findById(ctx.id))!;
    const signed = [c.partyASignature?.status, c.partyBSignature?.status].filter((st) => st === 'VERIFIED');
    expect(signed).toHaveLength(1);
    // Bên còn lại ký lại được bình thường
    await (c.partyASignature?.status === 'VERIFIED' ? signB(ctx) : ctx.signSimple());
  });

  it.each([
    ['bản nháp', { status: ContractStatus.DRAFT }, 'chưa chốt bản chính thức'],
    ['đã hủy', { status: ContractStatus.CLOSED }, 'đã hủy'],
    ['import đã ký giấy', { source: 'IMPORTED', offlineSigned: true }, 'đã được hai bên ký trực tiếp'],
    ['chưa có PDF', { unsignedPdfUrl: null }, 'chưa có file PDF'],
  ])('không cho khách ký hợp đồng %s', async (_label, patch, message) => {
    const { service, signSimple, id } = await setup({ partyBSigned: false });
    await ContractModel.updateOne({ _id: id }, patch);
    await expect(signSimple()).rejects.toThrow(message);
    await expect(service.getDocumentToSign('t', 'jwt')).rejects.toThrow(message);
    await expect(service.uploadPartyASigned('t', 'jwt', unsignedPdf)).rejects.toThrow(message);
  });
});
