import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { ZaloBotClient } from '../zalo-bot/zalo-bot.client';
import { ZaloBotConfigService } from '../zalo-bot/zalo-bot.config';
import { ZaloOwnerRecipientService } from '../zalo-bot/zalo-owner-recipient.service';
import { TaxReminder, TaxReminderDocument } from './schemas/tax-reminder.schema';
import { FORM_LABELS, REMINDER_DAYS, TaxDeclarationStatus } from './tax.constants';
import { formatVnDay, vnParts } from './tax-period.util';
import { SYSTEM_ACTOR, TaxService } from './tax.service';

const HOUR_MS = 3600_000;
/** Chỉ nhắn trong khoảng 8h–20h giờ VN. */
const SEND_FROM_HOUR = 8;
const SEND_TO_HOUR = 20;

type Overview = Awaited<ReturnType<TaxService['overview']>>;

export interface TaxReminderMessage {
  key: string;
  text: string;
}

const money = (n: number) => `${Math.round(n).toLocaleString('vi-VN')}đ`;

/** Mốc nhắc nhỏ nhất đã tới (15/7/3/1/0 ngày); chưa tới mốc nào → null. */
function reminderBucket(daysLeft: number): string | null {
  if (daysLeft < 0) return `late${Math.floor((-daysLeft - 1) / 7)}`;
  const due = REMINDER_DAYS.filter((d) => daysLeft <= d);
  return due.length ? String(Math.min(...due)) : null;
}

/** Nội dung nhắc cần gửi tại thời điểm hiện tại — hàm thuần, khoá chống trùng nằm trong `key`. */
export function buildReminders(overview: Overview, adminUrl: string): TaxReminderMessage[] {
  const out: TaxReminderMessage[] = [];
  const link = adminUrl ? `\n${adminUrl}/tax` : '';

  for (const o of overview.obligations) {
    if (!o.ended) continue;
    const form = FORM_LABELS[o.formType];
    const bucket = reminderBucket(o.daysLeft);
    const when = o.daysLeft < 0 ? `đã quá hạn ${-o.daysLeft} ngày` : o.daysLeft === 0 ? 'hết hạn HÔM NAY' : `còn ${o.daysLeft} ngày`;
    if (!o.filed) {
      const figures = `Doanh thu: ${money(o.revenue)}${o.payable ? `\nThuế phải nộp: ${money(o.payable)}` : ''}`;
      if (bucket) {
        out.push({
          key: `DEADLINE:${o.periodKey}:${bucket}`,
          text: `[Khai báo thuế] ${o.label} — ${when} (hạn ${formatVnDay(o.deadline)})\nMẫu: ${form}\n${figures}\nMở tờ khai để kiểm tra và nộp:${link}`,
        });
      } else if (o.declaration) {
        out.push({
          key: `READY:${o.periodKey}`,
          text: `[Khai báo thuế] Đã lập xong tờ khai ${o.label}\nMẫu: ${form}\n${figures}\nHạn nộp: ${formatVnDay(o.deadline)}${link}`,
        });
      }
    } else if (o.amountDue > 0 && bucket) {
      out.push({
        key: `PAYMENT:${o.periodKey}:${bucket}`,
        text: `[Khai báo thuế] Chưa ghi nhận nộp tiền thuế ${o.label} — ${when} (hạn ${formatVnDay(o.deadline)})\nSố thuế: ${money(o.amountDue)}${link}`,
      });
    }
  }

  const { revenue, limit, crossedAt } = overview.threshold;
  if (crossedAt) {
    out.push({
      key: `THRESHOLD:${overview.year}:100`,
      text: `[Khai báo thuế] Doanh thu ${overview.year} đã vượt 1 tỷ (${money(revenue)}, ngày ${formatVnDay(crossedAt)}).\nTừ quý này phải khai và nộp thuế theo quý (mẫu 01/CNKD).${link}`,
    });
  } else if (revenue >= limit * 0.8) {
    out.push({
      key: `THRESHOLD:${overview.year}:80`,
      text: `[Khai báo thuế] Doanh thu ${overview.year} đạt ${money(revenue)}, còn ${money(limit - revenue)} nữa là vượt mức 1 tỷ và phải khai, nộp thuế theo quý.${link}`,
    });
  }
  return out;
}

export interface TaxAutomationResult {
  created: string[];
  refreshed: string[];
  reminders: number;
}

/**
 * Tự động hoá khai thuế, chạy mỗi giờ:
 *  1. Kỳ vừa kết thúc → tự lập bản nháp tờ khai (bản nháp lập sớm trước khi hết kỳ được tính lại một lần).
 *  2. Nhắc chủ shop qua Zalo Bot theo hạn nộp và mốc doanh thu 1 tỷ (bật trong Thiết lập).
 * Không tự sửa số liệu bản nháp sau khi kỳ đã kết thúc: admin có thể đã nhập các số đó lên cổng thuế.
 * Nộp tờ khai luôn do chủ hộ làm — cổng thuế yêu cầu captcha và OTP của người nộp thuế.
 */
@Injectable()
export class TaxAutomationService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TaxAutomationService.name);
  private timer?: NodeJS.Timeout;
  private first?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly tax: TaxService,
    @InjectModel(TaxReminder.name) private readonly reminderModel: Model<TaxReminderDocument>,
    private readonly zaloConfig: ZaloBotConfigService,
    private readonly zaloClient: ZaloBotClient,
    private readonly recipients: ZaloOwnerRecipientService,
  ) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test' || process.env.TAX_AUTOMATION_ENABLED === 'false') return;
    this.first = setTimeout(() => void this.tick(), 60_000);
    this.timer = setInterval(() => void this.tick(), HOUR_MS);
    this.first.unref();
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const r = await this.runOnce();
      if (r.created.length || r.refreshed.length || r.reminders) {
        this.logger.log(`Khai báo thuế: lập ${r.created.length}, tính lại ${r.refreshed.length}, nhắc ${r.reminders}`);
      }
    } catch (e) {
      this.logger.error(`Khai báo thuế tự động lỗi: ${(e as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  async runOnce(now = new Date()): Promise<TaxAutomationResult> {
    const result: TaxAutomationResult = { created: [], refreshed: [], reminders: 0 };
    const settings = await this.tax.getSettings();
    if (!settings.confirmed) return result;

    const thisYear = vnParts(now).year;
    const startYear = vnParts(settings.businessStartDate).year;
    // Kỳ cuối năm có hạn 31/01 năm sau nên luôn xét cả năm trước.
    for (const year of [thisYear - 1, thisYear].filter((y) => y >= startYear)) {
      let overview = await this.tax.overview(year, now);
      const before = result.created.length + result.refreshed.length;
      for (const o of overview.obligations.filter((x) => x.ended)) {
        if (!o.declaration) {
          const { created } = await this.tax.createDeclaration(o.periodKey, SYSTEM_ACTOR);
          if (created) result.created.push(o.periodKey);
        } else if (
          o.declaration.status === TaxDeclarationStatus.DRAFT &&
          o.declaration.computedAt < o.to &&
          !o.declaration.transactionCode
        ) {
          await this.tax.recalculate(String(o.declaration._id), SYSTEM_ACTOR);
          result.refreshed.push(o.periodKey);
        }
      }
      if (result.created.length + result.refreshed.length > before) overview = await this.tax.overview(year, now);
      if (settings.zaloReminderEnabled) result.reminders += await this.sendReminders(overview, now);
    }
    return result;
  }

  private async sendReminders(overview: Overview, now: Date): Promise<number> {
    const cfg = this.zaloConfig.get();
    const hour = new Date(now.getTime() + 7 * HOUR_MS).getUTCHours();
    if (!cfg.enabled || hour < SEND_FROM_HOUR || hour >= SEND_TO_HOUR) return 0;
    const messages = buildReminders(overview, cfg.adminUrl);
    if (!messages.length) return 0;
    const recipients = await this.recipients.getApprovedRecipients();
    let sent = 0;
    for (const m of messages) {
      for (const r of recipients) {
        if (await this.sendOnce(`${m.key}:${r.chatId}`, r.chatId, m.text, now)) sent++;
      }
    }
    return sent;
  }

  /** Giữ chỗ trước khi gửi: nhiều instance hoặc khởi động lại cũng chỉ gửi một lần. */
  private async sendOnce(key: string, chatId: string, text: string, now: Date): Promise<boolean> {
    try {
      await this.reminderModel.create({ key, text });
    } catch (e) {
      if ((e as { code?: number }).code === 11000) return false;
      throw e;
    }
    const res = await this.zaloClient.sendMessage(chatId, text);
    if (res.ok) {
      await this.reminderModel.updateOne({ key }, { $set: { sentAt: now } }).exec();
      return true;
    }
    if (res.errorClass === 'TRANSIENT') {
      await this.reminderModel.deleteOne({ key }).exec(); // lượt sau thử lại
    } else {
      await this.reminderModel.updateOne({ key }, { $set: { errorCode: String(res.errorCode ?? res.errorClass) } }).exec();
    }
    this.logger.warn(`Không gửi được nhắc thuế ${key.split(':').slice(0, 3).join(':')}: ${res.errorClass}`);
    return false;
  }
}
