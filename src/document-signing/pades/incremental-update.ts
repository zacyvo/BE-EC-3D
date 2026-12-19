import { BadRequestException } from '@nestjs/common';
import * as crypto from 'crypto';
import { PDFArray, PDFDocument, PDFObject, PDFRef } from 'pdf-lib';

interface XrefEntry {
  num: number;
  gen: number;
  offset: number;
}

interface PreviousXref {
  offset: number;
  size: number;
  isStream: boolean;
}

function serializeObject(obj: PDFObject): Buffer {
  const bytes = new Uint8Array(obj.sizeInBytes());
  obj.copyBytesInto(bytes, 0);
  return Buffer.from(bytes);
}

/**
 * Nối thêm 1 revision (INCREMENTAL UPDATE) vào file PDF: giữ nguyên từng byte của file gốc, chỉ ghi
 * thêm object mới / object bị sửa + xref mới ở cuối file. Nhờ vậy chữ ký số đã có vẫn hợp lệ và
 * TamperCheckService.assertIncrementalOnly khớp byte-for-byte với bản gốc.
 *
 * pdf-lib chỉ được dùng để ĐỌC cấu trúc và dựng object mới — KHÔNG gọi doc.save() (save ghi lại
 * toàn bộ file, phá chữ ký cũ và lệch byte so với bản gốc).
 */
export class IncrementalUpdate {
  /** Object có sẵn bị sửa — cần ghi lại trong revision mới */
  private readonly modified = new Map<number, PDFRef>();

  private constructor(
    private readonly pdf: Buffer,
    readonly doc: PDFDocument,
    readonly catalogRef: PDFRef,
    private readonly prev: PreviousXref,
    private readonly firstNewObjectNumber: number,
  ) {}

  static async open(pdf: Buffer): Promise<IncrementalUpdate> {
    if (pdf.length < 5 || pdf.subarray(0, 5).toString('latin1') !== '%PDF-') {
      throw new BadRequestException('File không phải định dạng PDF hợp lệ');
    }
    let doc: PDFDocument;
    try {
      doc = await PDFDocument.load(pdf, { updateMetadata: false });
    } catch (err) {
      if ((err as Error)?.name === 'EncryptedPDFError' || /encrypted/i.test((err as Error)?.message ?? '')) {
        throw new BadRequestException('File PDF đang được mã hoá / đặt mật khẩu — không thể ký số');
      }
      throw new BadRequestException('Không đọc được cấu trúc file PDF để ký số');
    }
    if (doc.isEncrypted) {
      throw new BadRequestException('File PDF đang được mã hoá / đặt mật khẩu — không thể ký số');
    }

    const prev = readPreviousXref(pdf);
    const firstNewObjectNumber = Math.max(prev.size, doc.context.largestObjectNumber + 1);
    doc.context.largestObjectNumber = firstNewObjectNumber - 1;

    const catalogRef = doc.context.trailerInfo.Root;
    if (!(catalogRef instanceof PDFRef)) {
      throw new BadRequestException('Cấu trúc file PDF không hợp lệ (thiếu catalog)');
    }
    if (doc.getPageCount() === 0) throw new BadRequestException('File PDF không có trang nào');
    return new IncrementalUpdate(pdf, doc, catalogRef, prev, firstNewObjectNumber);
  }

  get xrefKind(): string {
    return this.prev.isStream ? 'xref stream' : 'xref table';
  }

  /** Trang theo chỉ số, chặn trong phạm vi file */
  page(index: number) {
    const pages = this.doc.getPages();
    return pages[Math.min(Math.max(index, 0), pages.length - 1)];
  }

  markModified(ref: PDFRef): void {
    this.modified.set(ref.objectNumber, ref);
  }

  /**
   * Ghi revision mới. `raw`: object tự dựng sẵn byte (VD /Sig dict cần biết chính xác vị trí
   * /ByteRange), ghi sau cùng; `rawOffset` là vị trí của nó trong file kết quả.
   */
  async write(raw?: { ref: PDFRef; bytes: Buffer }): Promise<{ out: Buffer; rawOffset: number }> {
    const ctx = this.doc.context;
    // Nhúng font / ảnh — pdf-lib chỉ ghi các object này khi flush
    await this.doc.flush();

    const toWrite = new Map<number, [PDFRef, PDFObject]>();
    for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
      if (ref.objectNumber >= this.firstNewObjectNumber || this.modified.has(ref.objectNumber)) {
        toWrite.set(ref.objectNumber, [ref, obj]);
      }
    }
    for (const ref of this.modified.values()) {
      if (!toWrite.has(ref.objectNumber)) toWrite.set(ref.objectNumber, [ref, ctx.lookup(ref)!]);
    }

    const chunks: Buffer[] = [];
    let offset = this.pdf.length;
    const append = (b: Buffer) => {
      chunks.push(b);
      offset += b.length;
    };
    const lastByte = this.pdf[this.pdf.length - 1];
    if (lastByte !== 0x0a && lastByte !== 0x0d) append(Buffer.from('\n', 'latin1'));

    const entries: XrefEntry[] = [];
    for (const [ref, obj] of [...toWrite.values()].sort((a, b) => a[0].objectNumber - b[0].objectNumber)) {
      entries.push({ num: ref.objectNumber, gen: ref.generationNumber, offset });
      append(
        Buffer.concat([
          Buffer.from(`${ref.objectNumber} ${ref.generationNumber} obj\n`, 'latin1'),
          serializeObject(obj),
          Buffer.from('\nendobj\n', 'latin1'),
        ]),
      );
    }

    const rawOffset = offset;
    if (raw) {
      entries.push({ num: raw.ref.objectNumber, gen: 0, offset });
      append(raw.bytes);
    }
    append(this.buildXrefSection(entries, offset));
    return { out: Buffer.concat([this.pdf, ...chunks]), rawOffset };
  }

  /**
   * Xref của revision mới — cùng loại với revision trước: file gốc dùng xref stream (PDF 1.5+,
   * VD file xuất từ Word/Acrobat) thì revision mới cũng là xref stream, ngược lại là bảng xref.
   */
  private buildXrefSection(entries: XrefEntry[], xrefOffset: number): Buffer {
    const { prev, catalogRef } = this;
    const { trailerInfo } = this.doc.context;
    const info = trailerInfo.Info instanceof PDFRef ? ` /Info ${trailerInfo.Info.toString()}` : '';
    const prevId = trailerInfo.ID instanceof PDFArray ? trailerInfo.ID : undefined;
    const firstId = prevId?.get(0)?.toString() ?? `<${crypto.randomBytes(16).toString('hex').toUpperCase()}>`;
    const newId = `<${crypto.randomBytes(16).toString('hex').toUpperCase()}>`;
    const id = ` /ID [${firstId} ${newId}]`;

    const all = [...entries];
    let xrefStreamNum: number | undefined;
    if (prev.isStream) {
      xrefStreamNum = Math.max(prev.size, ...all.map((e) => e.num + 1));
      all.push({ num: xrefStreamNum, gen: 0, offset: xrefOffset });
    }
    all.sort((a, b) => a.num - b.num);
    const size = Math.max(prev.size, ...all.map((e) => e.num + 1));

    // Gom các số hiệu liên tiếp thành subsection
    const runs: XrefEntry[][] = [];
    for (const e of all) {
      const last = runs[runs.length - 1];
      if (last && last[last.length - 1].num + 1 === e.num) last.push(e);
      else runs.push([e]);
    }

    if (!prev.isStream) {
      let s = 'xref\n';
      for (const run of runs) {
        s += `${run[0].num} ${run.length}\n`;
        for (const e of run) {
          s += `${String(e.offset).padStart(10, '0')} ${String(e.gen).padStart(5, '0')} n\r\n`;
        }
      }
      s += `trailer\n<< /Size ${size} /Root ${catalogRef.toString()}${info}${id} /Prev ${prev.offset} >>\n`;
      s += `startxref\n${xrefOffset}\n%%EOF\n`;
      return Buffer.from(s, 'latin1');
    }

    // Xref stream: W [1 4 2] — type(1) | offset(4) | generation(2), không nén
    const rows = Buffer.alloc(all.length * 7);
    all.forEach((e, i) => {
      rows.writeUInt8(1, i * 7);
      rows.writeUInt32BE(e.offset, i * 7 + 1);
      rows.writeUInt16BE(e.gen, i * 7 + 5);
    });
    const index = runs.map((r) => `${r[0].num} ${r.length}`).join(' ');
    const dict =
      `${xrefStreamNum} 0 obj\n<< /Type /XRef /Size ${size} /W [1 4 2] /Index [${index}]` +
      ` /Root ${catalogRef.toString()}${info}${id} /Prev ${prev.offset} /Length ${rows.length} >>\nstream\n`;
    return Buffer.concat([
      Buffer.from(dict, 'latin1'),
      rows,
      Buffer.from(`\nendstream\nendobj\nstartxref\n${xrefOffset}\n%%EOF\n`, 'latin1'),
    ]);
  }
}

/** Đọc startxref cuối file + /Size + loại xref (bảng truyền thống hay xref stream) của revision trước */
function readPreviousXref(pdf: Buffer): PreviousXref {
  const tailStart = Math.max(0, pdf.length - 4096);
  const tail = pdf.subarray(tailStart).toString('latin1');
  const idx = tail.lastIndexOf('startxref');
  const m = idx === -1 ? null : /startxref\s+(\d+)/.exec(tail.slice(idx));
  if (!m) throw new BadRequestException('Cấu trúc file PDF không hợp lệ (thiếu startxref)');
  const offset = Number(m[1]);
  if (!Number.isFinite(offset) || offset >= pdf.length) {
    throw new BadRequestException('Cấu trúc file PDF không hợp lệ (startxref sai)');
  }

  const head = pdf.subarray(offset, Math.min(pdf.length, offset + 4096)).toString('latin1');
  const trimmed = head.replace(/^\s+/, '');
  let isStream: boolean;
  let sizeWindow: string;
  if (trimmed.startsWith('xref')) {
    isStream = false;
    const trailerIdx = pdf.indexOf('trailer', offset, 'latin1');
    sizeWindow = trailerIdx === -1 ? '' : pdf.subarray(trailerIdx, trailerIdx + 2048).toString('latin1');
  } else if (/^\d+\s+\d+\s+obj/.test(trimmed)) {
    isStream = true;
    sizeWindow = trimmed;
  } else {
    throw new BadRequestException('Cấu trúc file PDF không hợp lệ (xref không đọc được)');
  }
  const sizeMatch = /\/Size\s+(\d+)/.exec(sizeWindow);
  return { offset, size: sizeMatch ? Number(sizeMatch[1]) : 0, isStream };
}
