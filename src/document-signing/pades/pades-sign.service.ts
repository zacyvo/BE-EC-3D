import { BadRequestException, Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import * as forge from 'node-forge';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFFont,
  PDFImage,
  PDFName,
  PDFNumber,
  PDFOperator,
  PDFRef,
  PDFString,
  beginText,
  concatTransformationMatrix,
  drawObject,
  endText,
  moveText,
  popGraphicsState,
  pushGraphicsState,
  rectangle,
  setFillingRgbColor,
  setFontAndSize,
  setLineWidth,
  setStrokingRgbColor,
  showText,
  stroke,
} from 'pdf-lib';
import { IncrementalUpdate } from './incremental-update';
import { certCommonName, SignerCredentials } from './pkcs12';

// @pdf-lib/fontkit là bundle UMD (module.exports = fontkit) — dự án không bật esModuleInterop nên
// `import fontkit from` sẽ ra undefined lúc chạy; require trực tiếp để lấy đúng object.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const fontkit = require('@pdf-lib/fontkit');

const FONTS_DIR = path.join(__dirname, '..', 'pdf-generation', 'fonts');

/**
 * Dung lượng dành sẵn cho CMS trong /Contents (byte). CMS gồm chữ ký RSA + chứng thư ký + các
 * chứng thư trung gian nhúng kèm — với chuỗi 3 chứng thư RSA-4096 vẫn < 10KB.
 */
const SIGNATURE_MAX_BYTES = 16_384;
const BYTE_RANGE_PLACEHOLDER = `[0 ${'0'.repeat(10)} ${'0'.repeat(10)} ${'0'.repeat(10)}]`;

/** Vị trí hiển thị chữ ký trên trang (toạ độ PDF user space, gốc ở góc dưới-trái) */
export interface SignatureAppearance {
  pageIndex: number;
  rect: [number, number, number, number];
}

export interface PadesSignOptions {
  credentials: SignerCredentials;
  reason?: string;
  location?: string;
  signingTime?: Date;
  /** null/undefined → chữ ký ẩn (không có hình trên trang) */
  appearance?: SignatureAppearance | null;
  /** Tiền tố tên field chữ ký trong AcroForm (chỉ ASCII) */
  fieldNamePrefix?: string;
}

export interface StampSignatureOptions {
  /** Ảnh chữ ký (PNG) */
  png: Buffer;
  signerName: string;
  signedAt: Date;
  appearance: SignatureAppearance;
}

/** Chặn ảnh PNG nhỏ byte nhưng kích thước khổng lồ (giải nén tốn hết RAM) */
const MAX_STAMP_PIXELS = 6_000_000;

/** PDF text string dạng UTF-16BE có BOM — bắt buộc để chứa tiếng Việt có dấu */
function pdfTextHex(text: string): string {
  const utf16be = Buffer.from(text, 'utf16le').swap16();
  return `<FEFF${utf16be.toString('hex').toUpperCase()}>`;
}

function pdfDate(date: Date): string {
  const iso = date.toISOString(); // 2026-11-12T03:04:05.000Z
  return `(D:${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z)`;
}

function formatVnDateTime(date: Date): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Ho_Chi_Minh',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value]),
  );
  return `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}:${parts.second}`;
}

/**
 * Ký số PAdES (CMS detached, SubFilter adbe.pkcs7.detached, SHA-256/RSA) trực tiếp trên server.
 *
 * Chữ ký được ghi dưới dạng INCREMENTAL UPDATE (xem IncrementalUpdate): toàn bộ byte của file gốc
 * giữ nguyên nên các chữ ký số đã có trước đó vẫn hợp lệ (ký chồng nhiều bên).
 */
@Injectable()
export class PadesSignService {
  private readonly logger = new Logger(PadesSignService.name);
  private fontCache?: { regular: Buffer; bold: Buffer };

  /**
   * Font cho hình chữ ký (cần glyph tiếng Việt). Ưu tiên Roboto trong pdf-generation/fonts (dùng
   * chung với PDF hợp đồng); thiếu file thì dùng bản Roboto đi kèm package pdfmake.
   */
  private fonts() {
    if (!this.fontCache) {
      const pick = (...candidates: string[]) => {
        const found = candidates.find((p) => fs.existsSync(p));
        if (!found) throw new InternalServerErrorException('Thiếu font Roboto để dựng hình chữ ký số');
        return fs.readFileSync(found);
      };
      const bundled = path.join(path.dirname(require.resolve('pdfmake/package.json')), 'fonts', 'Roboto');
      this.fontCache = {
        regular: pick(path.join(FONTS_DIR, 'Roboto-Regular.ttf'), path.join(bundled, 'Roboto-Regular.ttf')),
        bold: pick(
          path.join(FONTS_DIR, 'Roboto-Bold.ttf'),
          path.join(bundled, 'Roboto-Medium.ttf'),
          path.join(bundled, 'Roboto-Regular.ttf'),
        ),
      };
    }
    return this.fontCache;
  }

  async sign(pdf: Buffer, options: PadesSignOptions): Promise<Buffer> {
    const signingTime = options.signingTime ?? new Date();
    const { certificate } = options.credentials;
    const signerCN = certCommonName(certificate.subject);
    const issuerCN = certCommonName(certificate.issuer);

    const update = await IncrementalUpdate.open(pdf);
    const { doc, catalogRef } = update;
    const ctx = doc.context;
    const markModified = (ref: PDFRef) => update.markModified(ref);
    const appearance = options.appearance ?? null;
    const page = update.page(appearance?.pageIndex ?? doc.getPageCount() - 1);

    // /Sig dict ghi tay (cần kiểm soát chính xác vị trí byte của /ByteRange & /Contents)
    const sigRef = ctx.nextRef();

    // ── Hình chữ ký (appearance stream) ─────────────────────────────────────
    let apRef: PDFRef | undefined;
    let rect: [number, number, number, number] = [0, 0, 0, 0];
    if (appearance) {
      rect = appearance.rect;
      doc.registerFontkit(fontkit);
      const { regular, bold } = this.fonts();
      const fontRegular = await doc.embedFont(regular, { subset: true });
      const fontBold = await doc.embedFont(bold, { subset: true });
      const lines: { text: string; font: PDFFont; name: string }[] = [
        { text: `Ký bởi: ${signerCN || '—'}`, font: fontBold, name: 'F2' },
        { text: `Ngày ký: ${formatVnDateTime(signingTime)}`, font: fontRegular, name: 'F1' },
      ];
      if (options.reason) lines.push({ text: `Lý do: ${options.reason}`, font: fontRegular, name: 'F1' });
      if (issuerCN) lines.push({ text: `Chứng thư: ${issuerCN}`, font: fontRegular, name: 'F1' });
      const apStream = this.buildAppearanceStream(doc, rect, lines, {
        F1: fontRegular.ref,
        F2: fontBold.ref,
      });
      apRef = ctx.register(apStream);
    }

    // ── Field chữ ký + widget annotation ────────────────────────────────────
    const fieldName = `${options.fieldNamePrefix ?? 'Signature'}_${signingTime.getTime()}`;
    const widget = ctx.obj({
      Type: 'Annot',
      Subtype: 'Widget',
      FT: 'Sig',
      T: PDFString.of(fieldName),
      V: sigRef,
      Rect: rect,
      F: 132, // Print + Locked
      P: page.ref,
      ...(apRef ? { AP: { N: apRef } } : {}),
    });
    const widgetRef = ctx.register(widget);

    const annots = page.node.get(PDFName.of('Annots'));
    if (annots instanceof PDFRef) {
      ctx.lookup(annots, PDFArray).push(widgetRef);
      markModified(annots);
    } else if (annots instanceof PDFArray) {
      annots.push(widgetRef);
      markModified(page.ref);
    } else {
      page.node.set(PDFName.of('Annots'), ctx.obj([widgetRef]));
      markModified(page.ref);
    }

    const catalog = doc.catalog;
    const acroFormEntry = catalog.get(PDFName.of('AcroForm'));
    let acroForm: PDFDict;
    if (acroFormEntry instanceof PDFRef) {
      acroForm = ctx.lookup(acroFormEntry, PDFDict);
      markModified(acroFormEntry);
    } else if (acroFormEntry instanceof PDFDict) {
      acroForm = acroFormEntry;
      markModified(catalogRef);
    } else {
      acroForm = ctx.obj({ Fields: [] });
      catalog.set(PDFName.of('AcroForm'), ctx.register(acroForm));
      markModified(catalogRef);
    }
    const fields = acroForm.get(PDFName.of('Fields'));
    if (fields instanceof PDFRef) {
      ctx.lookup(fields, PDFArray).push(widgetRef);
      markModified(fields);
    } else if (fields instanceof PDFArray) {
      fields.push(widgetRef);
    } else {
      acroForm.set(PDFName.of('Fields'), ctx.obj([widgetRef]));
    }
    acroForm.set(PDFName.of('SigFlags'), PDFNumber.of(3)); // SignaturesExist + AppendOnly

    // ── Ghi revision mới ────────────────────────────────────────────────────
    const sigParts = [
      `${sigRef.objectNumber} 0 obj\n<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached`,
      ` /Name ${pdfTextHex(signerCN)}`,
      options.reason ? ` /Reason ${pdfTextHex(options.reason)}` : '',
      options.location ? ` /Location ${pdfTextHex(options.location)}` : '',
      ` /M ${pdfDate(signingTime)}`,
      ' /ByteRange ',
    ];
    const sigHead = sigParts.join('');
    const contentsHex = '0'.repeat(SIGNATURE_MAX_BYTES * 2);
    const sigObj = `${sigHead}${BYTE_RANGE_PLACEHOLDER} /Contents <${contentsHex}> >>\nendobj\n`;
    const { out, rawOffset: sigObjOffset } = await update.write({ ref: sigRef, bytes: Buffer.from(sigObj, 'latin1') });
    const byteRangePos = sigObjOffset + sigHead.length;
    const contentsStart = byteRangePos + BYTE_RANGE_PLACEHOLDER.length + ' /Contents '.length; // vị trí '<'
    const contentsEnd = contentsStart + contentsHex.length + 2; // ngay sau '>'

    // ── Điền /ByteRange rồi ký ──────────────────────────────────────────────
    const byteRange = `[0 ${contentsStart} ${contentsEnd} ${out.length - contentsEnd}]`;
    if (byteRange.length > BYTE_RANGE_PLACEHOLDER.length) {
      throw new BadRequestException('File PDF quá lớn để ký số');
    }
    out.write(byteRange.padEnd(BYTE_RANGE_PLACEHOLDER.length, ' '), byteRangePos, 'latin1');

    const signedContent = Buffer.concat([out.subarray(0, contentsStart), out.subarray(contentsEnd)]);
    const cmsHex = this.createCmsSignature(signedContent, options.credentials, signingTime);
    if (cmsHex.length > contentsHex.length) {
      throw new InternalServerErrorException('Chữ ký số vượt quá dung lượng dành sẵn trong file PDF');
    }
    out.write(cmsHex, contentsStart + 1, 'latin1');

    this.logger.log(
      `Đã ký số PDF (${pdf.length} → ${out.length} byte, ${update.xrefKind}, ${appearance ? 'hiển thị' : 'ẩn'})`,
    );
    return out;
  }

  /**
   * Chèn ảnh chữ ký điện tử đơn giản (vẽ tay / nhập tên) vào NỘI DUNG trang, kèm dòng "Ký điện tử:
   * họ tên · thời điểm". Cũng là incremental update. Chỉ dùng khi file CHƯA có chữ ký số của bên
   * kia — sửa nội dung trang sau khi đã ký số làm trình đọc PDF báo file bị thay đổi.
   */
  async stampSignatureImage(pdf: Buffer, options: StampSignatureOptions): Promise<Buffer> {
    const { png, appearance } = options;
    // IHDR luôn là chunk đầu: width ở byte 16, height ở byte 20
    const pixels = png.length >= 24 ? png.readUInt32BE(16) * png.readUInt32BE(20) : 0;
    if (pixels === 0 || pixels > MAX_STAMP_PIXELS) throw new BadRequestException('Ảnh chữ ký không hợp lệ hoặc quá lớn');

    const update = await IncrementalUpdate.open(pdf);
    const { doc } = update;
    const ctx = doc.context;
    const page = update.page(appearance.pageIndex);

    let image: PDFImage;
    try {
      image = await doc.embedPng(png);
    } catch {
      throw new BadRequestException('Ảnh chữ ký không hợp lệ (cần định dạng PNG)');
    }
    doc.registerFontkit(fontkit);
    const font = await doc.embedFont(this.fonts().regular, { subset: true });

    const [x1, y1, x2, y2] = appearance.rect;
    const width = x2 - x1;
    const height = y2 - y1;
    const caption = `Ký điện tử: ${options.signerName} · ${formatVnDateTime(options.signedAt)}`;
    const captionSize = Math.max(3.5, Math.min(6.5, width / font.widthOfTextAtSize(caption, 1)));
    const captionHeight = captionSize * 1.4;
    const fit = image.scaleToFit(width, height - captionHeight);

    const form = ctx.formXObject(
      [
        pushGraphicsState(),
        concatTransformationMatrix(
          fit.width, 0, 0, fit.height,
          (width - fit.width) / 2,
          captionHeight + (height - captionHeight - fit.height) / 2,
        ),
        drawObject('Img'),
        popGraphicsState(),
        setFillingRgbColor(0.35, 0.35, 0.35),
        beginText(),
        setFontAndSize('F1', captionSize),
        moveText(Math.max(0, (width - font.widthOfTextAtSize(caption, captionSize)) / 2), captionSize * 0.3),
        showText(font.encodeText(caption)),
        endText(),
      ],
      { BBox: [0, 0, width, height], Resources: { XObject: { Img: image.ref }, Font: { F1: font.ref } } },
    );

    // Resources có thể kế thừa từ /Pages hoặc dùng chung nhiều trang → sao chép rồi mới thêm
    const resources = this.copyDict(doc, page.node.Resources());
    const xObjects = this.copyDict(doc, resources.lookupMaybe(PDFName.of('XObject'), PDFDict));
    const name = `SignatureStamp${options.signedAt.getTime()}`;
    xObjects.set(PDFName.of(name), ctx.register(form));
    resources.set(PDFName.of('XObject'), xObjects);
    page.node.set(PDFName.of('Resources'), resources);

    // Bọc nội dung cũ trong q…Q để phép biến đổi toạ độ còn dở của trang không làm lệch chữ ký
    const contents = page.node.get(PDFName.of('Contents'));
    const resolved = contents && ctx.lookup(contents);
    const existing = resolved instanceof PDFArray ? resolved.asArray() : contents ? [contents] : [];
    page.node.set(
      PDFName.of('Contents'),
      ctx.obj([
        ctx.register(ctx.stream('q\n')),
        ...existing,
        ctx.register(ctx.stream(`\nQ\nq 1 0 0 1 ${x1.toFixed(2)} ${y1.toFixed(2)} cm /${name} Do Q\n`)),
      ]),
    );
    update.markModified(page.ref);

    return (await update.write()).out;
  }

  private copyDict(doc: PDFDocument, source: PDFDict | undefined): PDFDict {
    const copy = doc.context.obj({}) as PDFDict;
    for (const [key, value] of source?.entries() ?? []) copy.set(key, value);
    return copy;
  }

  /** CMS SignedData detached (RFC 5652): signed attributes contentType + messageDigest + signingTime */
  private createCmsSignature(content: Buffer, credentials: SignerCredentials, signingTime: Date): string {
    const p7 = forge.pkcs7.createSignedData();
    p7.content = forge.util.createBuffer(content.toString('binary'));
    p7.addCertificate(credentials.certificate);
    for (const cert of credentials.chain) p7.addCertificate(cert);
    p7.addSigner({
      key: credentials.privateKey,
      certificate: credentials.certificate,
      digestAlgorithm: forge.pki.oids.sha256,
      authenticatedAttributes: [
        { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
        { type: forge.pki.oids.messageDigest },
        // forge chấp nhận Date cho signingTime dù typings khai báo string
        { type: forge.pki.oids.signingTime, value: signingTime as unknown as string },
      ],
    });
    p7.sign({ detached: true });
    const asn1 = p7.toAsn1();
    this.useOriginalIssuerDer(asn1, credentials.certificate);
    const der = forge.asn1.toDer(asn1).getBytes();
    return Buffer.from(der, 'binary').toString('hex').toUpperCase();
  }

  /**
   * node-forge dựng lại issuer trong SignerInfo.issuerAndSerialNumber từ các field đã parse, và
   * encode UTF-8 LẦN NỮA với field UTF8String (DN tiếng Việt có dấu) → issuer không còn khớp
   * chứng thư, Acrobat/poppler/OpenSSL báo "signer certificate not found". Thay bằng đúng ASN.1
   * issuer gốc trong TBSCertificate của chứng thư. issuerAndSerialNumber không thuộc phần dữ liệu
   * được ký (signed attributes) nên thay sau khi ký không ảnh hưởng chữ ký.
   */
  private useOriginalIssuerDer(contentInfo: forge.asn1.Asn1, cert: forge.pki.Certificate): void {
    const tbs = (cert as unknown as { tbsCertificate?: forge.asn1.Asn1 }).tbsCertificate;
    const tbsFields = tbs?.value as forge.asn1.Asn1[] | undefined;
    if (!tbsFields) return;
    // TBSCertificate: [0] version (tuỳ chọn) | serialNumber | signature | issuer | …
    const hasVersion = tbsFields[0]?.tagClass === forge.asn1.Class.CONTEXT_SPECIFIC;
    const issuer = tbsFields[hasVersion ? 3 : 2];

    const signedData = ((contentInfo.value as forge.asn1.Asn1[])[1]?.value as forge.asn1.Asn1[])?.[0];
    const sdFields = signedData?.value as forge.asn1.Asn1[] | undefined;
    const signerInfos = sdFields?.[sdFields.length - 1]?.value as forge.asn1.Asn1[] | undefined;
    const issuerAndSerial = (signerInfos?.[0]?.value as forge.asn1.Asn1[] | undefined)?.[1];
    if (!issuer || !issuerAndSerial || !Array.isArray(issuerAndSerial.value)) {
      this.logger.warn('Không định vị được issuerAndSerialNumber trong CMS — giữ nguyên bản node-forge dựng');
      return;
    }
    issuerAndSerial.value[0] = issuer;
  }

  /** Khung chữ ký kiểu "con dấu số": viền + các dòng thông tin người ký, tự co cỡ chữ cho vừa khung */
  private buildAppearanceStream(
    doc: PDFDocument,
    rect: [number, number, number, number],
    lines: { text: string; font: PDFFont; name: string }[],
    fontRefs: Record<string, PDFRef>,
  ) {
    const width = Math.max(1, rect[2] - rect[0]);
    const height = Math.max(1, rect[3] - rect[1]);
    const pad = 4;
    const lineGap = 1.3;
    const baseSize = Math.min(8.5, (height - pad * 2) / (lines.length * lineGap));
    const sized = lines.map((l) => {
      const widthAt1 = l.font.widthOfTextAtSize(l.text, 1);
      const size = Math.max(4, Math.min(baseSize, (width - pad * 2) / Math.max(widthAt1, 0.0001)));
      return { ...l, size };
    });
    const blockHeight = sized.reduce((sum, l) => sum + l.size * lineGap, 0);
    let y = (height + blockHeight) / 2 - sized[0].size;

    const ops: PDFOperator[] = [
      pushGraphicsState(),
      setStrokingRgbColor(0.78, 0.07, 0.07),
      setLineWidth(0.8),
      rectangle(0.5, 0.5, width - 1, height - 1),
      stroke(),
      setFillingRgbColor(0.78, 0.07, 0.07),
    ];
    for (const l of sized) {
      ops.push(
        beginText(),
        setFontAndSize(l.name, l.size),
        moveText(pad, y),
        showText(l.font.encodeText(l.text)),
        endText(),
      );
      y -= l.size * lineGap;
    }
    ops.push(popGraphicsState());

    const ctx = doc.context;
    const fontDict = ctx.obj(Object.fromEntries(Object.entries(fontRefs)));
    return ctx.formXObject(ops, {
      BBox: [0, 0, width, height],
      Resources: { Font: fontDict },
    });
  }
}
