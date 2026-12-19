import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { loadPdfjs, STANDARD_FONT_DATA_URL } from '../pdfjs/pdfjs-loader';

/**
 * Đảm bảo file PDF mới upload là bản "incremental update" nối thêm từ file trước đó — không sửa
 * bất kỳ byte nào trong phần đã tồn tại. Đây là cách PDF signature hoạt động (mỗi lần ký chỉ nối
 * thêm 1 revision mới), nên đây cũng là cách duy nhất để đảm bảo Bên B/Bên A ký đúng bản hệ thống
 * đã tạo ra, không phải một bản nội dung khác đã bị chỉnh sửa.
 *
 * Trên thực tế, nhiều phần mềm ký số hợp lệ (kể cả Adobe Acrobat) khi mở 1 PDF không phải do
 * chính nó tạo ra sẽ tự "sửa/tối ưu" lại cấu trúc file (thứ tự object, xref, whitespace...) trước
 * khi ký — nội dung nhìn thấy không đổi nhưng byte thì khác, khiến check byte-for-byte false
 * positive. Vì vậy: ưu tiên so khớp byte-for-byte (rẻ, chắc chắn tuyệt đối); nếu không khớp mới
 * fallback sang so sánh NỘI DUNG VĂN BẢN đã trích xuất từ 2 file — vẫn bắt được việc chỉnh sửa
 * điều khoản hợp đồng, nhưng không bị false positive do công cụ ký hợp lệ tái cấu trúc file.
 */
@Injectable()
export class TamperCheckService {
  private readonly logger = new Logger(TamperCheckService.name);

  async assertIncrementalOnly(previousPdf: Buffer, newPdf: Buffer): Promise<void> {
    if (newPdf.length <= previousPdf.length) {
      throw new BadRequestException(
        'File tải lên không lớn hơn bản mới nhất trên hệ thống — có vẻ không phải bản đã ký, hoặc bạn ký trên file cũ. Vui lòng tải lại file từ hệ thống rồi ký lại.',
      );
    }
    if (newPdf.subarray(0, previousPdf.length).equals(previousPdf)) {
      return;
    }

    const [previousText, newText] = await Promise.all([
      this.extractText(previousPdf),
      this.extractText(newPdf),
    ]);

    if (previousText === null || newText === null || !this.textsMatch(previousText, newText)) {
      throw new BadRequestException(
        'Nội dung file không khớp với bản mới nhất trên hệ thống (file bị chỉnh sửa, hoặc bên kia đã ký sau khi bạn tải file). Vui lòng tải lại file từ hệ thống rồi ký trực tiếp, không chỉnh sửa nội dung.',
      );
    }

    this.logger.warn(
      'File đã ký không khớp byte-for-byte nhưng nội dung văn bản khớp — chấp nhận (công cụ ký đã tái cấu trúc file khi ký, ví dụ Adobe Acrobat).',
    );
  }

  private textsMatch(previousText: string, newText: string): boolean {
    const normalize = (s: string) => s.replace(/\s+/g, ' ').trim();
    const prev = normalize(previousText);
    const next = normalize(newText);
    return prev.length > 0 && next.includes(prev);
  }

  private async extractText(buffer: Buffer): Promise<string | null> {
    const pdfjsLib = await loadPdfjs();
    const loadingTask = pdfjsLib.getDocument({
      data: new Uint8Array(buffer),
      standardFontDataUrl: STANDARD_FONT_DATA_URL,
      useSystemFonts: true,
    });
    try {
      const pdf = await loadingTask.promise;
      let text = '';
      for (let i = 1; i <= pdf.numPages; i++) {
        const page = await pdf.getPage(i);
        const content = await page.getTextContent();
        text += content.items.map((item) => ('str' in item ? item.str : '')).join(' ') + '\n';
      }
      return text;
    } catch (err) {
      this.logger.warn(`Không trích xuất được văn bản PDF để so sánh nội dung: ${(err as Error).message}`);
      return null;
    } finally {
      await loadingTask.destroy();
    }
  }
}
