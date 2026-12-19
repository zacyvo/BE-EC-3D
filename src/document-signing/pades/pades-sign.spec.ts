import { BadRequestException } from '@nestjs/common';
import * as forge from 'node-forge';
import { PDFArray, PDFDict, PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { PdfGenerationService } from '../pdf-generation/pdf-generation.service';
import { ContractPdfInput } from '../pdf-generation/contract-pdf.definition';
import { PadesSignService } from './pades-sign.service';
import { PadesVerifyService } from './pades-verify.service';
import { SignaturePlacementService } from './signature-placement.service';
import { TamperCheckService } from './tamper-check.service';
import { loadPkcs12, SignerCredentials } from './pkcs12';
import { makeTestP12 as makeP12, useBundledFontsIfMissing } from '../testing/test-pki';
import { makeTestPng } from '../testing/test-png';
import { loadPdfjs } from '../pdfjs/pdfjs-loader';

/**
 * Chạy: NODE_OPTIONS=--experimental-vm-modules npx jest pades-sign (pdfjs-dist là ESM-only).
 *
 * Ký số PAdES trên server — dùng PDF hợp đồng THẬT do pdfmake sinh ra + chứng thư tự ký sinh trong
 * test, rồi xác thực lại bằng chính PadesVerifyService / TamperCheckService của luồng upload.
 */
jest.setTimeout(60_000);

const input: ContractPdfInput = {
  template: 'DEFAULT',
  contractNo: '0001/HĐ-2026',
  createdAt: new Date('2026-11-01T00:00:00Z'),
  items: [{ productCode: 'ABC123', productName: 'Đèn in 3D', quantity: 2, unitPrice: 500_000, subtotal: 1_000_000 }],
  totalAmount: 1_000_000,
  partyA: { name: 'Nguyễn Văn A', address: 'Q1', representative: 'Nguyễn Văn A', position: '', phone: '0900000000', email: '', taxCode: '' },
  partyB: { name: 'Luxe Glow', address: 'Tân Phú', representative: 'Quách Phương Thanh Trúc', position: 'Giám đốc', phone: '', email: '', taxCode: '' },
  signPlace: 'TP. Hồ Chí Minh',
  signDate: new Date('2026-11-02T00:00:00Z'),
  technicalRequirements: '',
  paymentSchedule: [{ percent: 100, timing: 'ngay khi ký hợp đồng' }],
  bankAccountNumber: '1',
  bankName: 'VPBANK',
  bankAccountHolder: 'LUXE GLOW',
  deliveryAddress: 'Q1',
} as ContractPdfInput;

describe('PadesSignService', () => {
  const signer = new PadesSignService();
  const verifier = new PadesVerifyService();
  const placement = new SignaturePlacementService();
  const tamper = new TamperCheckService();
  let unsigned: Buffer;
  let partyB: SignerCredentials;
  let partyA: SignerCredentials;

  beforeAll(async () => {
    useBundledFontsIfMissing();
    unsigned = await new PdfGenerationService().generateContractPdf(input);
    partyB = loadPkcs12(makeP12('QUÁCH PHƯƠNG THANH TRÚC', 'secret-b'), 'secret-b');
    partyA = loadPkcs12(makeP12('NGUYỄN VĂN A', 'secret-a'), 'secret-a');
  });

  it('đặt khung chữ ký dưới dòng "ĐẠI DIỆN BÊN B" của template', async () => {
    const box = await placement.resolve(unsigned, 'B');
    expect(box.anchored).toBe(true);
    const [x1, y1, x2, y2] = box.rect;
    expect(x2 - x1).toBeGreaterThan(100);
    expect(y2 - y1).toBeGreaterThanOrEqual(34);
    expect(x1).toBeGreaterThan(297 - 100); // nửa phải trang A4 (cột Bên B)
  });

  it('ký 1 lần: incremental (giữ nguyên byte gốc) và chữ ký hợp lệ', async () => {
    const appearance = await placement.resolve(unsigned, 'B');
    const signed = await signer.sign(unsigned, {
      credentials: partyB,
      reason: 'Ký hợp đồng số 0001/HĐ-2026',
      location: 'TP. Hồ Chí Minh',
      appearance,
    });

    expect(signed.subarray(0, unsigned.length).equals(unsigned)).toBe(true);
    await expect(tamper.assertIncrementalOnly(unsigned, signed)).resolves.toBeUndefined();

    const sigs = verifier.verify(signed);
    expect(sigs).toHaveLength(1);
    expect(sigs[0]).toMatchObject({
      byteRangeValid: true,
      coversToEndOfFile: true,
      digestValid: true,
      signatureValid: true,
      signerCertCN: 'QUÁCH PHƯƠNG THANH TRÚC',
      subFilter: 'adbe.pkcs7.detached',
    });
    expect(sigs[0].signingTime).toBeInstanceOf(Date);

    // pdf-lib đọc lại được: có đúng 1 field chữ ký
    const reloaded = await PDFDocument.load(signed, { updateMetadata: false });
    expect(reloaded.getForm().getFields().map((f) => f.constructor.name)).toEqual(['PDFSignature']);
  });

  it('ký chồng (Bên B rồi Bên A): cả 2 chữ ký đều hợp lệ', async () => {
    const signedB = await signer.sign(unsigned, { credentials: partyB, appearance: await placement.resolve(unsigned, 'B') });
    const signedAB = await signer.sign(signedB, { credentials: partyA, appearance: await placement.resolve(signedB, 'A') });

    expect(signedAB.subarray(0, signedB.length).equals(signedB)).toBe(true);
    const sigs = verifier.verify(signedAB);
    expect(sigs).toHaveLength(2);
    expect(sigs.every((s) => s.digestValid && s.signatureValid)).toBe(true);
    expect(sigs[0].coversToEndOfFile).toBe(false);
    expect(sigs[1].coversToEndOfFile).toBe(true);
    expect(sigs.map((s) => s.signerCertCN)).toEqual(['QUÁCH PHƯƠNG THANH TRÚC', 'NGUYỄN VĂN A']);
  });

  it('ký được PDF dùng xref stream / object stream (file import từ Word, Acrobat…)', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([595, 842]);
    page.drawText('Contract imported', { x: 50, y: 700, font: await doc.embedFont(StandardFonts.Helvetica) });
    const pdf = Buffer.from(await doc.save({ useObjectStreams: true }));
    expect(pdf.toString('latin1')).toContain('/XRef');

    const box = await placement.resolve(pdf, 'B');
    expect(box.anchored).toBe(false); // không có khối ký → góc dưới phải trang cuối
    const signed = await signer.sign(pdf, { credentials: partyB, appearance: box });
    const sigs = verifier.verify(signed);
    expect(sigs).toHaveLength(1);
    expect(sigs[0].digestValid && sigs[0].signatureValid && sigs[0].coversToEndOfFile).toBe(true);
    await expect(PDFDocument.load(signed, { updateMetadata: false })).resolves.toBeDefined();
  });

  it('chữ ký ẩn (không hiển thị trên trang) vẫn hợp lệ', async () => {
    const signed = await signer.sign(unsigned, { credentials: partyB, appearance: null });
    const [sig] = verifier.verify(signed);
    expect(sig.digestValid && sig.signatureValid).toBe(true);
  });

  it('SignerInfo dùng đúng issuer DER của chứng thư khi tên CA có dấu (lỗi double-UTF8 của node-forge)', async () => {
    const creds = loadPkcs12(makeP12('TRẦN THỊ B', 'pw', { issuerCN: 'CA Thử Nghiệm Việt Nam' }), 'pw');
    const signed = await signer.sign(unsigned, { credentials: creds, appearance: null });

    const text = signed.toString('latin1');
    const m = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)/.exec(text)!;
    const hex = text.slice(Number(m[2]) + 1, Number(m[3]) - 1).replace(/(00)+$/, '');
    const cms = forge.asn1.fromDer(forge.util.createBuffer(Buffer.from(hex, 'hex').toString('binary')), {
      parseAllBytes: false,
    } as unknown as boolean);
    const signedData = ((cms.value as forge.asn1.Asn1[])[1].value as forge.asn1.Asn1[])[0].value as forge.asn1.Asn1[];
    const signerInfo = (signedData[signedData.length - 1].value as forge.asn1.Asn1[])[0].value as forge.asn1.Asn1[];
    const issuerInSignerInfo = (signerInfo[1].value as forge.asn1.Asn1[])[0];

    const certIssuer = forge.pki.distinguishedNameToAsn1(creds.certificate.issuer);
    const tbs = (creds.certificate as unknown as { tbsCertificate: forge.asn1.Asn1 }).tbsCertificate;
    const tbsIssuer = (tbs.value as forge.asn1.Asn1[])[3];
    const der = (n: forge.asn1.Asn1) => forge.asn1.toDer(n).getBytes();
    expect(der(issuerInSignerInfo)).toBe(der(tbsIssuer));
    // bằng chứng lỗi gốc: forge dựng lại DN từ field đã parse sẽ ra byte khác
    expect(der(certIssuer)).not.toBe(der(tbsIssuer));
    expect(verifier.verify(signed)[0].signerCertIssuer).toBe('CA Thử Nghiệm Việt Nam');
  });

  it('PadesVerifyService chấp nhận chữ ký có timestamp (unsigned attribute) — như Acrobat khi bật timestamp server', async () => {
    const signed = await signer.sign(unsigned, { credentials: partyB, appearance: null });
    const text = signed.toString('latin1');
    const m = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)/.exec(text)!;
    const hexStart = Number(m[2]) + 1;
    const hexEnd = Number(m[3]) - 1;
    // Giữ nguyên phần đệm 0: parseAllBytes:false đã bỏ qua byte thừa sau CMS. Cắt "00" ở cuối sẽ cắt nhầm
    // byte 0x00 thật của chữ ký (khoảng 1/256 lần).
    const hex = text.slice(hexStart, hexEnd);
    const cms = forge.asn1.fromDer(forge.util.createBuffer(Buffer.from(hex, 'hex').toString('binary')), {
      parseAllBytes: false,
    } as unknown as boolean);
    const signedData = ((cms.value as forge.asn1.Asn1[])[1].value as forge.asn1.Asn1[])[0].value as forge.asn1.Asn1[];
    const signerInfo = (signedData[signedData.length - 1].value as forge.asn1.Asn1[])[0];

    // unsignedAttrs [1] { id-aa-timeStampToken (1.2.840.113549.1.9.16.2.14) SET { ContentInfo giả } }
    const { asn1 } = forge;
    const fakeToken = asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.OID, false, asn1.oidToDer('1.2.840.113549.1.7.2').getBytes()),
    ]);
    const tsAttr = asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.OID, false, asn1.oidToDer('1.2.840.113549.1.9.16.2.14').getBytes()),
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SET, true, [fakeToken]),
    ]);
    (signerInfo.value as forge.asn1.Asn1[]).push(asn1.create(asn1.Class.CONTEXT_SPECIFIC, 1, true, [tsAttr]));

    const newHex = Buffer.from(asn1.toDer(cms).getBytes(), 'binary').toString('hex').toUpperCase();
    const patched = Buffer.from(signed);
    patched.write(newHex.padEnd(hexEnd - hexStart, '0'), hexStart, 'latin1');

    const [sig] = verifier.verify(patched);
    expect(sig).toMatchObject({ digestValid: true, signatureValid: true, coversToEndOfFile: true });
  });

  describe('stampSignatureImage — chèn chữ ký vẽ tay / nhập tên vào PDF', () => {
    const signedAt = new Date('2026-12-20T03:04:05Z');
    const stamp = async (pdf: Buffer, png = makeTestPng()) =>
      signer.stampSignatureImage(pdf, {
        png,
        signerName: 'Nguyễn Thị Hường',
        signedAt,
        appearance: await placement.resolve(pdf, 'A'),
      });
    /** Chữ của chú thích + vị trí thật trên trang (pdfjs tính cả các phép biến đổi toạ độ) */
    const caption = async (pdf: Buffer) => {
      const doc = await (await loadPdfjs()).getDocument({ data: new Uint8Array(pdf) }).promise;
      for (let i = 1; i <= doc.numPages; i++) {
        const items = (await (await doc.getPage(i)).getTextContent()).items as { str: string; transform: number[] }[];
        const hit = items.find((it) => it.str?.startsWith('Ký điện tử:'));
        if (hit) return { text: hit.str, page: i, x: hit.transform[4], y: hit.transform[5] };
      }
      return undefined;
    };

    it('giữ nguyên byte gốc, đặt đúng cột Bên A, có họ tên + giờ Việt Nam', async () => {
      const stamped = await stamp(unsigned);
      expect(stamped.subarray(0, unsigned.length).equals(unsigned)).toBe(true);
      expect(verifier.verify(stamped)).toHaveLength(0);

      const box = await placement.resolve(unsigned, 'A');
      const c = (await caption(stamped))!;
      expect(c.text).toBe('Ký điện tử: Nguyễn Thị Hường · 20/12/2026 10:04:05');
      expect(c.page).toBe(box.pageIndex + 1);
      expect(c.x).toBeGreaterThanOrEqual(box.rect[0]);
      expect(c.x).toBeLessThan(297); // nửa trái trang A4
      expect(c.y).toBeGreaterThan(box.rect[1]);
      expect(c.y).toBeLessThan(box.rect[3]);
    });

    it('Bên B ký số lên bản đã chèn: hợp lệ, khung Bên B không đổi chỗ; ký trên bản gốc cũ thì bị phát hiện', async () => {
      const stamped = await stamp(unsigned);
      const boxB = await placement.resolve(unsigned, 'B');
      expect((await placement.resolve(stamped, 'B')).rect).toEqual(boxB.rect);

      const signed = await signer.sign(stamped, { credentials: partyB, appearance: boxB });
      expect(signed.subarray(0, stamped.length).equals(stamped)).toBe(true);
      expect(verifier.verify(signed)).toMatchObject([{ digestValid: true, signatureValid: true, coversToEndOfFile: true }]);

      const onOldFile = await signer.sign(unsigned, { credentials: partyB, appearance: boxB });
      const padded = Buffer.concat([onOldFile, Buffer.alloc(stamped.length, 0x20)]); // không để lọt nhờ kích thước
      await expect(tamper.assertIncrementalOnly(stamped, padded)).rejects.toThrow('bên kia đã ký sau khi bạn tải file');
    });

    it('file import: xref stream, Resources kế thừa, toạ độ trang còn dở → vẫn đúng góc trái dưới', async () => {
      const doc = await PDFDocument.create();
      const page = doc.addPage([595, 842]);
      page.drawText('Contract imported', { x: 50, y: 700, font: await doc.embedFont(StandardFonts.Helvetica) });
      await doc.flush();
      // Chuyển Resources lên node /Pages (kế thừa) và thêm phép co giãn không khôi phục (thiếu Q)
      const resources = page.node.Resources()!;
      (page.node.Parent() as unknown as PDFDict).set(PDFName.of('Resources'), resources);
      page.node.delete(PDFName.of('Resources'));
      const contents = page.node.Contents() as PDFArray;
      const dangling = doc.context.register(doc.context.stream('0.5 0 0 0.5 100 100 cm'));
      page.node.set(PDFName.of('Contents'), doc.context.obj([...contents.asArray(), dangling]));
      const pdf = Buffer.from(await doc.save({ useObjectStreams: true }));

      const stamped = await stamp(pdf);
      expect(stamped.subarray(0, pdf.length).equals(pdf)).toBe(true);
      const c = (await caption(stamped))!;
      expect(c.x).toBeGreaterThanOrEqual(40);
      expect(c.x).toBeLessThan(240);
      expect(c.y).toBeGreaterThan(40);
      expect(c.y).toBeLessThan(60);
      // Nội dung cũ vẫn đọc được (Resources kế thừa không bị mất)
      const reread = await (await loadPdfjs()).getDocument({ data: new Uint8Array(stamped) }).promise;
      const text = (await (await reread.getPage(1)).getTextContent()).items.map((i) => ('str' in i ? i.str : '')).join(' ');
      expect(text).toContain('Contract imported');
    });

    it('từ chối ảnh hỏng và ảnh có kích thước khổng lồ', async () => {
      await expect(stamp(unsigned, Buffer.from('iVBORw0KGgo=', 'base64'))).rejects.toBeInstanceOf(BadRequestException);
      const bomb = makeTestPng(10, 10);
      bomb.writeUInt32BE(50_000, 16);
      bomb.writeUInt32BE(50_000, 20);
      await expect(stamp(unsigned, bomb)).rejects.toThrow('quá lớn');
    });
  });

  it('báo lỗi rõ ràng khi sai mật khẩu chứng thư', () => {
    const p12 = makeP12('X', 'right');
    expect(() => loadPkcs12(p12, 'wrong')).toThrow(BadRequestException);
    expect(() => loadPkcs12(p12, 'wrong')).toThrow('Mật khẩu chứng thư số không đúng');
  });
});
