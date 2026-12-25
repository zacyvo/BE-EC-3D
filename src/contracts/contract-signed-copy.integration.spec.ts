import { BadRequestException, ConflictException, Logger } from '@nestjs/common';
import mongoose, { Connection, Model, Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { PDFDocument } from 'pdf-lib';
import {
  Contract,
  ContractDocument,
  ContractSchema,
  ContractStatus,
  PartySignatureStatus,
  PartySignMethod,
  SignatureMode,
} from './schemas/contract.schema';
import { ContractsService } from './contracts.service';
import { ContractSignedCopyService } from './contract-signed-copy.service';
import { PdfInspectService } from '../document-signing/pdfjs/pdf-inspect.service';

/** Chạy: NODE_OPTIONS=--experimental-vm-modules npx jest contract-signed-copy (pdfjs-dist là ESM-only) */
jest.setTimeout(120_000);

const staffId = new Types.ObjectId().toString();
let mongod: MongoMemoryServer;
let conn: Connection;
let ContractModel: Model<ContractDocument>;

async function pdf(pages = 1) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage();
  const buffer = Buffer.from(await doc.save());
  return { buffer, size: buffer.length, originalname: 'hop-dong-da-ky.pdf' };
}

function build() {
  const files = new Map<string, Buffer>([
    ['mem://unsigned', Buffer.from('unsigned')],
    ['mem://by-b', Buffer.from('by-b')],
  ]);
  const storage = {
    downloadPdf: jest.fn(async (url: string) => files.get(url)!),
    uploadPdf: jest.fn(async (buf: Buffer, publicId: string) => {
      files.set(`mem://${publicId}`, buf);
      return { url: `mem://${publicId}`, publicId };
    }),
    deleteRaw: jest.fn(async (publicId: string) => void files.delete(`mem://${publicId}`)),
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const revenue = { create: jest.fn(async () => ({ _id: new Types.ObjectId() })) };
  const none = {} as never;
  const contracts = new ContractsService(
    ContractModel, none, revenue as never, none, none, audit as never, none,
    { get: (_k: string, d?: string) => d } as never,
    none, storage as never, none, none, none, none, none, none,
  );
  const service = new ContractSignedCopyService(
    ContractModel, contracts, audit as never, storage as never, new PdfInspectService(),
  );
  return { contracts, service, files, storage, audit };
}

async function setup(patch: Record<string, unknown> = {}) {
  const ctx = build();
  const c = await ContractModel.create({
    contractNo: `${new Types.ObjectId()}/HĐ-2026`,
    status: ContractStatus.FINAL,
    userId: new Types.ObjectId(),
    userPhone: '0912345678',
    accessToken: new Types.ObjectId().toString(),
    securityCode: 'ABCDEFGH',
    createdBy: new Types.ObjectId(staffId),
    unsignedPdfUrl: 'mem://unsigned',
    ...patch,
  });
  const id = c._id.toString();
  jest.spyOn(ctx.contracts as any, 'resolveAuthorized').mockImplementation(() => ContractModel.findById(id).exec());
  return { ...ctx, id };
}

const DIGITAL_B = {
  status: PartySignatureStatus.VERIFIED,
  signMethod: PartySignMethod.SYSTEM_SERVER_CERT,
  signedPdfUrl: 'mem://by-b',
  signerCertCN: 'LUXE GLOW',
};

beforeAll(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: process.env.MONGOMS_VERSION ?? '5.0.19' } });
  conn = await mongoose.createConnection(mongod.getUri()).asPromise();
  ContractModel = conn.model(Contract.name, ContractSchema) as unknown as Model<ContractDocument>;
  await ContractModel.init();
});
afterAll(async () => {
  await conn?.close();
  await mongod?.stop();
});
beforeEach(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('Admin tải bản đủ chữ ký', () => {
  it('hai bên chuyển Đã ký, khách xem đúng file, hoàn tất không cần force', async () => {
    const { service, contracts, id } = await setup();
    const file = await pdf(2);
    const res = await service.upload(id, file, staffId);

    expect(res.partyASignature).toMatchObject({ status: 'VERIFIED', mode: SignatureMode.PAPER });
    expect(res.partyBSignature).toMatchObject({ status: 'VERIFIED', signMethod: PartySignMethod.PAPER_COPY });
    expect(res.signedCopy).toMatchObject({ pageCount: 2, uploadedByType: 'staff', confirmedBy: staffId });
    expect(res.status).toBe(ContractStatus.FINAL);
    expect(res.missingSignatures).toEqual([]);
    expect((await contracts.getPublicDocumentView('t', 'j')).buffer.equals(file.buffer)).toBe(true);
    expect((await service.getSignedCopy(id)).buffer.equals(file.buffer)).toBe(true);

    const done = await contracts.changeStatus(id, { status: ContractStatus.SUCCESS } as never, staffId);
    expect(done.status).toBe(ContractStatus.SUCCESS);
    expect(done.forceSuccess).toBeUndefined();
    await expect(service.remove(id, staffId)).rejects.toThrow('không thể gỡ');
  });

  it('giữ nguyên chữ ký số Bên B; gỡ bản tải lên thì chỉ Bên A về chưa ký', async () => {
    const { service, contracts, id } = await setup({ partyBSignature: DIGITAL_B });
    const res = await service.upload(id, await pdf(), staffId);
    expect(res.partyBSignature).toMatchObject(DIGITAL_B);
    expect((await contracts.getSignedPdfBuffer(id)).buffer.toString()).toBe('by-b');

    const removed = await service.remove(id, staffId);
    expect(removed.signedCopy).toBeUndefined();
    expect(removed.partyASignature.status).toBe('PENDING');
    expect(removed.partyBSignature).toMatchObject(DIGITAL_B);
    expect((await ContractModel.findById(id))!.signedCopy).toBeUndefined();
    expect((await contracts.getPublicDocumentView('t', 'j')).buffer.toString()).toBe('by-b');
  });

  it.each([ContractStatus.NEW, ContractStatus.DRAFT, ContractStatus.CLOSED])('%s → chặn', async (status) => {
    const { service, storage, id } = await setup({ status });
    await expect(service.upload(id, await pdf(), staffId)).rejects.toBeInstanceOf(BadRequestException);
    expect(storage.uploadPdf).not.toHaveBeenCalled();
  });

  it('file không phải PDF → chặn, không lưu', async () => {
    const { service, storage, id } = await setup();
    const buffer = Buffer.from('not a pdf');
    await expect(service.upload(id, { buffer, size: 9, originalname: 'x.pdf' }, staffId)).rejects.toThrow('PDF');
    expect(storage.uploadPdf).not.toHaveBeenCalled();
  });

  it('hợp đồng bị sửa trong lúc tải lên → 409 và xoá file vừa lưu', async () => {
    const { service, storage, id } = await setup();
    storage.uploadPdf.mockImplementationOnce(async (_b, publicId) => {
      await ContractModel.updateOne({ _id: id }, { $inc: { __v: 1 } });
      return { url: 'mem://x', publicId };
    });
    await expect(service.upload(id, await pdf(), staffId)).rejects.toBeInstanceOf(ConflictException);
    expect(storage.deleteRaw).toHaveBeenCalledTimes(1);
  });

  it('từ chối chữ ký Bên A → bản tải lên hết hiệu lực', async () => {
    const { service, contracts, id } = await setup();
    await service.upload(id, await pdf(), staffId);
    const res = await contracts.rejectPartyASignature(id, { reason: 'sai người ký' }, staffId);
    expect(res.signedCopy).toBeUndefined();
    expect(res.partyASignature).toMatchObject({ status: 'REJECTED', rejectReason: 'sai người ký' });
    expect(res.partyBSignature.status).toBe('PENDING');
  });
});

describe('Khách gửi bản đã ký', () => {
  it('chờ xác nhận, chưa đổi chữ ký, không lộ URL; admin xác nhận → hai bên Đã ký', async () => {
    const { service, contracts, id } = await setup();
    const file = await pdf();
    const pub = await service.submitByCustomer('t', 'j', file);
    expect(pub.customerSignedCopy).toEqual({
      originalFileName: 'hop-dong-da-ky.pdf',
      uploadedAt: expect.any(Date),
      reviewStatus: 'PENDING',
      rejectReason: '',
    });
    expect(pub.partyASignature!.status).toBe('PENDING');
    expect((await contracts.getPublicDocumentView('t', 'j')).buffer.toString()).toBe('unsigned');

    const sha = (await ContractModel.findById(id))!.customerSignedCopy!.sha256;
    const res = await service.acceptCustomerCopy(id, sha, staffId);
    expect(res.customerSignedCopy!.reviewStatus).toBe('ACCEPTED');
    expect(res.signedCopy).toMatchObject({ uploadedByType: 'user', confirmedBy: staffId, sha256: sha });
    expect(res.partyASignature.status).toBe('VERIFIED');
    expect(res.partyBSignature.status).toBe('VERIFIED');
    expect((await contracts.getPublicDocumentView('t', 'j')).buffer.equals(file.buffer)).toBe(true);
    await expect(service.submitByCustomer('t', 'j', file)).rejects.toThrow('đủ chữ ký');
  });

  it('khách đổi file sau khi admin xem → 409', async () => {
    const { service, id } = await setup();
    await service.submitByCustomer('t', 'j', await pdf(1));
    const seen = (await ContractModel.findById(id))!.customerSignedCopy!.sha256;
    await service.submitByCustomer('t', 'j', await pdf(3));
    await expect(service.acceptCustomerCopy(id, seen, staffId)).rejects.toBeInstanceOf(ConflictException);
  });

  it('từ chối → khách thấy lý do và gửi lại được', async () => {
    const { service, id } = await setup();
    await service.submitByCustomer('t', 'j', await pdf());
    const res = await service.rejectCustomerCopy(id, { reason: 'thiếu trang' }, staffId);
    expect(res.customerSignedCopy).toMatchObject({ reviewStatus: 'REJECTED', rejectReason: 'thiếu trang' });
    expect(res.partyASignature.status).toBe('PENDING');
    const again = await service.submitByCustomer('t', 'j', await pdf());
    expect(again.customerSignedCopy).toMatchObject({ reviewStatus: 'PENDING', rejectReason: '' });
  });

  it('admin tự tải bản khác → file khách gửi được thay thế', async () => {
    const { service, id } = await setup();
    await service.submitByCustomer('t', 'j', await pdf());
    const res = await service.upload(id, await pdf(2), staffId);
    expect(res.customerSignedCopy!.reviewStatus).toBe('SUPERSEDED');
    expect(res.signedCopy!.uploadedByType).toBe('staff');
  });

  it('chưa chốt hoặc đã xác nhận ký ngoài hệ thống → chặn', async () => {
    const draft = await setup({ status: ContractStatus.DRAFT });
    await expect(draft.service.submitByCustomer('t', 'j', await pdf())).rejects.toThrow('chưa chốt');
    const offline = await setup({ offlineSigned: true });
    await expect(offline.service.submitByCustomer('t', 'j', await pdf())).rejects.toThrow('đủ chữ ký');
  });
});
