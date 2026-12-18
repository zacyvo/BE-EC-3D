import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types, UpdateQuery } from 'mongoose';
import { AuditService } from '../audit/audit.service';
import { BankTransferConfigService } from '../payments/bank-transfer.config';
import { Staff, StaffDocument } from '../staff/schemas/staff.schema';
import { TaxAdjustment, TaxAdjustmentDocument } from './schemas/tax-adjustment.schema';
import { TaxDeclaration, TaxDeclarationDocument } from './schemas/tax-declaration.schema';
import { TaxSetting, TaxSettingDocument } from './schemas/tax-setting.schema';
import {
  CreateTaxAdjustmentDto,
  SubmitTaxDeclarationDto,
  TaxPaymentDto,
  TaxResultDto,
  UpdateTaxDeclarationDto,
  UpdateTaxSettingDto,
} from './dto/tax.dto';
import {
  ACTIVITY_LABELS,
  CHANNEL_LABELS,
  ChannelRule,
  DEFAULT_CHANNEL_RULES,
  FirstQuarterScope,
  FORM_LABELS,
  INDUSTRY_GROUPS,
  PIT_REDUCTION,
  QUARTERLY_LIMIT,
  REVENUE_METHOD_LIMIT,
  TAX_AUDIT_MODULE,
  TAX_CHANNELS,
  TAX_FREE_THRESHOLD,
  TaxActivity,
  TaxChannel,
  TaxDeclarationStatus,
  TaxFilingMode,
  TaxFormType,
  TaxIndustryGroup,
} from './tax.constants';
import {
  CNKD_ROW_LETTER,
  computeQuarterly,
  computeRevenueNotice,
  estimateWithheld,
  LedgerRow,
  lineFields,
  PlatformWithheld,
  platformWithheld,
  sumAmounts,
  TaxComputation,
  tknRowCode,
} from './tax-engine.util';
import {
  buildObligations,
  daysUntil,
  formatVnDay,
  nextWorkingDay,
  parsePeriodKey,
  parseVnDay,
  quarterOf,
  TaxObligation,
  vnDate,
  vnParts,
} from './tax-period.util';
import { TaxRevenueService } from './tax-revenue.service';

const DAY_MS = 86_400_000;
export const SYSTEM_ACTOR = 'system';

/** Thông tin HKD đang công khai ở footer/trang pháp lý của website — chỉ là giá trị gợi ý, admin phải
 * kiểm tra và bấm lưu (confirmedAt) thì tờ khai mới nộp được. */
const SUGGESTED_TAXPAYER = {
  name: 'Hộ kinh doanh Luxe Glow',
  taxCode: '079197022908',
  representative: 'Quách Phương Thanh Trúc',
  address: '315/3 Vườn Lài, Phường Phú Thọ Hòa, TP. Hồ Chí Minh',
  phone: '0909064680',
  email: 'support@luxe-glow.vn',
};
const SUGGESTED_BUSINESS_START = '2026-07-15';

export interface TaxWarning {
  code: string;
  level: 'info' | 'warning' | 'error';
  message: string;
}

export type TaxSettingView = Omit<TaxSetting, 'key' | 'channelRules'> & {
  channelRules: (ChannelRule & { channel: TaxChannel })[];
  confirmed: boolean;
};

interface YearState {
  year: number;
  settings: TaxSettingView;
  rows: LedgerRow[];
  /** "<kênh>:<mã đơn>" → thuế sàn khấu trừ thật, từ Đối soát sàn. */
  platformWithheld: Map<string, { vat: number; pit: number }>;
  quarterlyRevenue: [number, number, number, number];
  previousYearRevenue: number;
  obligations: TaxObligation[];
}

interface PeriodResult {
  rows: LedgerRow[];
  computation: TaxComputation;
  bySource: { channel: string; label: string; count: number; amount: number }[];
  cumulativeRevenue: number;
  withheldEstimate: { vat: number; pit: number };
  withheldPlatform: PlatformWithheld;
}

type LeanDeclaration = TaxDeclaration & { _id: Types.ObjectId };

const money = (n: number) => `${Math.round(n).toLocaleString('vi-VN')}đ`;
const isDuplicateKey = (e: unknown) => (e as { code?: number })?.code === 11000;

const isFiledStatus = (s: TaxDeclarationStatus) =>
  s === TaxDeclarationStatus.SUBMITTED || s === TaxDeclarationStatus.ACCEPTED;
const rulesOf = (settings: TaxSettingView) =>
  Object.fromEntries(settings.channelRules.map((r) => [r.channel, r])) as unknown as Record<TaxChannel, ChannelRule>;

function sumByChannel(rows: LedgerRow[]) {
  return TAX_CHANNELS.map((channel) => {
    const own = rows.filter((r) => r.channel === channel);
    return { channel, label: CHANNEL_LABELS[channel], count: own.length, amount: sumAmounts(own) };
  }).filter((c) => c.count > 0);
}

@Injectable()
export class TaxService {
  constructor(
    @InjectModel(TaxSetting.name) private readonly settingModel: Model<TaxSettingDocument>,
    @InjectModel(TaxDeclaration.name) private readonly declarationModel: Model<TaxDeclarationDocument>,
    @InjectModel(TaxAdjustment.name) private readonly adjustmentModel: Model<TaxAdjustmentDocument>,
    @InjectModel(Staff.name) private readonly staffModel: Model<StaffDocument>,
    private readonly revenue: TaxRevenueService,
    private readonly bankConfig: BankTransferConfigService,
    private readonly audit: AuditService,
  ) {}

  // ─── Thiết lập ───────────────────────────────────────────────────────────

  async getSettings(): Promise<TaxSettingView> {
    const doc = await this.settingModel.findOne({ key: 'default' }).lean().exec();
    const saved = new Map((doc?.channelRules ?? []).map((r) => [r.channel, r]));
    const channelRules = TAX_CHANNELS.map((channel) => {
      const { activity, group } = saved.get(channel) ?? DEFAULT_CHANNEL_RULES[channel];
      return { channel, activity, group };
    });
    if (doc) {
      return {
        taxpayer: doc.taxpayer,
        businessStartDate: doc.businessStartDate,
        locationCode: doc.locationCode,
        channelRules,
        filingMode: doc.filingMode,
        firstQuarterScope: doc.firstQuarterScope,
        bankAccounts: doc.bankAccounts,
        bankAccountsNotifiedAt: doc.bankAccountsNotifiedAt,
        zaloReminderEnabled: doc.zaloReminderEnabled,
        confirmedAt: doc.confirmedAt,
        confirmedBy: doc.confirmedBy,
        confirmed: !!doc.confirmedAt,
      };
    }
    return {
      taxpayer: SUGGESTED_TAXPAYER,
      businessStartDate: parseVnDay(SUGGESTED_BUSINESS_START),
      locationCode: '',
      channelRules,
      filingMode: TaxFilingMode.AUTO,
      firstQuarterScope: FirstQuarterScope.QUARTER_ONLY,
      bankAccounts: this.suggestedBankAccounts(),
      zaloReminderEnabled: false,
      confirmed: false,
    };
  }

  /** Tài khoản nhận tiền đang cấu hình cho thanh toán VietQR — đều phải khai trên 01/BK-STK. */
  private suggestedBankAccounts() {
    return Object.values(this.bankConfig.get().accounts)
      .filter((a) => a.accountNumber && a.bankName)
      .map((a) => ({ number: a.accountNumber, holder: a.accountName, bank: a.bankName, status: 'NEW' as const }));
  }

  async updateSettings(dto: UpdateTaxSettingDto, staffId: string): Promise<TaxSettingView> {
    const before = await this.getSettings();
    const { businessStartDate, bankAccountsNotifiedAt, ...rest } = dto;
    const start = parseVnDay(businessStartDate);
    if (start > new Date()) throw new BadRequestException('Ngày bắt đầu kinh doanh không được ở tương lai');
    await this.settingModel
      .updateOne(
        { key: 'default' },
        {
          $set: {
            ...rest,
            locationCode: dto.locationCode ?? '',
            businessStartDate: start,
            confirmedAt: new Date(),
            confirmedBy: staffId,
            ...(bankAccountsNotifiedAt ? { bankAccountsNotifiedAt: parseVnDay(bankAccountsNotifiedAt) } : {}),
          },
          ...(bankAccountsNotifiedAt ? {} : { $unset: { bankAccountsNotifiedAt: 1 } }),
        },
        { upsert: true, runValidators: true },
      )
      .exec();
    const after = await this.getSettings();
    await this.audit.log({
      actorId: staffId,
      actorType: 'staff',
      action: 'TAX_SETTINGS_UPDATE',
      module: TAX_AUDIT_MODULE,
      beforeData: before as unknown as Record<string, unknown>,
      afterData: after as unknown as Record<string, unknown>,
    });
    return after;
  }

  // ─── Tính toán ───────────────────────────────────────────────────────────

  private async loadYear(year: number): Promise<YearState> {
    const settings = await this.getSettings();
    const start = settings.businessStartDate;
    const rules = rulesOf(settings);
    const ledger = (y: number) => {
      const jan1 = vnDate(y, 1, 1);
      return this.revenue.buildLedger(jan1 > start ? jan1 : start, vnDate(y + 1, 1, 1), start, rules);
    };
    const [rows, previous] = await Promise.all([ledger(year), ledger(year - 1)]);
    const platformWithheld = await this.revenue.platformWithheld(rows);
    const quarterlyRevenue: [number, number, number, number] = [0, 0, 0, 0];
    for (const r of rows) quarterlyRevenue[quarterOf(r.date) - 1] += r.amount;
    const previousYearRevenue = sumAmounts(previous);
    const obligations = buildObligations({
      year,
      businessStart: start,
      quarterlyRevenue,
      previousYearRevenue,
      forceQuarterly: settings.filingMode === TaxFilingMode.QUARTERLY,
    });
    return { year, settings, rows, platformWithheld, quarterlyRevenue, previousYearRevenue, obligations };
  }

  private computePeriod(
    state: YearState,
    obligation: TaxObligation,
    withheldOverride?: { vat: number; pit: number },
  ): PeriodResult {
    const upToEnd = state.rows.filter((r) => r.date < obligation.to);
    // Quý đầu tiên vượt 1 tỷ có thể khai gộp từ đầu năm — tuỳ thiết lập.
    const cumulative =
      obligation.firstOverThreshold && state.settings.firstQuarterScope === FirstQuarterScope.CUMULATIVE;
    const rows = cumulative ? upToEnd : upToEnd.filter((r) => r.date >= obligation.from);
    const cumulativeRevenue = sumAmounts(upToEnd);
    const withheldEstimate = estimateWithheld(rows);
    const withheldPlatform = platformWithheld(rows, state.platformWithheld);

    let computation: TaxComputation;
    if (obligation.formType === TaxFormType.TKN_CNKD) {
      computation = computeRevenueNotice(rows, withheldOverride ?? withheldPlatform);
    } else {
      const prior = cumulative ? [] : upToEnd.filter((r) => r.date < obligation.from);
      computation = computeQuarterly({
        rows,
        year: state.year,
        priorSelfRevenue: sumAmounts(prior.filter((r) => r.activity !== TaxActivity.PLATFORM_WITHHELD)),
        cumulativeRevenue,
      });
    }
    return { rows, computation, bySource: sumByChannel(rows), cumulativeRevenue, withheldEstimate, withheldPlatform };
  }

  /** Các trường số liệu + thông tin kỳ được ghi đè mỗi lần tính lại bản nháp. */
  private snapshot(state: YearState, obligation: TaxObligation, result: PeriodResult) {
    const { label, from, to, ...period } = obligation;
    const { lines, totals, deductionCarry, platformRevenue } = result.computation;
    return {
      ...period,
      periodLabel: label,
      periodFrom: from,
      periodTo: to,
      taxpayer: state.settings.taxpayer,
      locationCode: state.settings.locationCode,
      lines,
      totals,
      deductionCarry,
      platformRevenue,
      bySource: result.bySource,
      cumulativeRevenue: result.cumulativeRevenue,
      withheldEstimate: result.withheldEstimate,
      withheldPlatform: result.withheldPlatform,
      ledger: result.rows,
      computedAt: new Date(),
    };
  }

  // ─── Tổng quan năm ───────────────────────────────────────────────────────

  async overview(year: number, now = new Date()) {
    const state = await this.loadYear(year);
    const { settings, rows } = state;
    const declarations = await this.declarationModel.find({ year }).sort({ amendmentNo: -1 }).lean<LeanDeclaration[]>().exec();
    const latest = new Map<string, LeanDeclaration>();
    for (const d of declarations) if (!latest.has(d.periodKey)) latest.set(d.periodKey, d);

    const total = sumAmounts(rows);
    const obligations = state.obligations.map((o) => {
      const d = latest.get(o.periodKey);
      // Đang soạn tờ khai bổ sung thì kỳ vẫn là "đã nộp": nghĩa vụ nộp tính theo bản đã nộp gần nhất.
      const versions = declarations.filter((v) => v.periodKey === o.periodKey);
      const filed = versions.find((v) => isFiledStatus(v.status));
      const paid = versions.reduce((sum, v) => sum + (v.payment?.amount ?? 0), 0);
      const live = this.computePeriod(state, o, d?.withheldOverride);
      return {
        periodKey: o.periodKey,
        label: o.label,
        formType: o.formType,
        formLabel: FORM_LABELS[o.formType],
        from: o.from,
        to: o.to,
        statutoryDeadline: o.statutoryDeadline,
        deadline: o.deadline,
        daysLeft: daysUntil(o.deadline, now),
        ended: now >= o.to,
        newBusiness: o.newBusiness,
        firstOverThreshold: o.firstOverThreshold,
        revenue: this.periodRevenue(live.computation),
        payable: live.computation.totals.payable,
        filed: !!filed,
        amountDue: filed ? Math.max(0, filed.totals.payable - paid) : 0,
        declaration: d ? this.summary(d) : null,
        drift: d ? this.drift(d, live) : null,
      };
    });
    const keys = new Set(state.obligations.map((o) => o.periodKey));
    return {
      year,
      settings,
      firstYear: vnParts(settings.businessStartDate).year,
      threshold: {
        revenue: total,
        limit: TAX_FREE_THRESHOLD,
        crossedAt: this.crossingDate(rows),
      },
      quarterlyRevenue: state.quarterlyRevenue,
      channels: sumByChannel(rows).map((c) => {
        const rule = settings.channelRules.find((r) => r.channel === c.channel)!;
        return { ...c, activityLabel: ACTIVITY_LABELS[rule.activity], groupLabel: INDUSTRY_GROUPS[rule.group].label };
      }),
      obligations,
      /** Tờ khai đã lập cho kỳ không còn phải khai (vd. đã vượt 1 tỷ nên chuyển sang khai quý). */
      obsolete: [...latest.values()].filter((d) => !keys.has(d.periodKey)).map((d) => this.summary(d)),
      warnings: await this.yearWarnings(state, total, now),
    };
  }

  /** Toàn bộ doanh thu của kỳ. Mẫu 01/CNKD không kê phần sàn đã khấu trừ nên phải cộng riêng. */
  private periodRevenue(c: Pick<TaxComputation, 'lines' | 'totals' | 'platformRevenue'>): number {
    return c.lines.some((l) => l.activity === TaxActivity.PLATFORM_WITHHELD)
      ? c.totals.revenue
      : c.totals.revenue + c.platformRevenue;
  }

  private summary(d: LeanDeclaration) {
    return {
      _id: d._id,
      periodKey: d.periodKey,
      periodLabel: d.periodLabel,
      formType: d.formType,
      amendmentNo: d.amendmentNo,
      status: d.status,
      revenue: this.periodRevenue(d),
      payable: d.totals.payable,
      computedAt: d.computedAt,
      submittedAt: d.submission?.submittedAt,
      transactionCode: d.submission?.transactionCode,
    };
  }

  /** Chênh lệch giữa dữ liệu bán hàng hiện tại và số liệu trên tờ khai; null khi khớp. */
  private drift(d: LeanDeclaration, live: PeriodResult) {
    const revenue = this.periodRevenue(live.computation) - this.periodRevenue(d);
    const payable = live.computation.totals.payable - d.totals.payable;
    // Mẫu 01/TKN-CNKD kê thuế sàn đã khấu trừ — số thật từ Đối soát sàn về sau cũng làm tờ khai cũ đi.
    const withheld =
      live.computation.totals.withheldVat + live.computation.totals.withheldPit - (d.totals.withheldVat + d.totals.withheldPit);
    return revenue || payable || withheld ? { revenue, payable, withheld } : null;
  }

  private crossingDate(rows: LedgerRow[]): Date | null {
    let sum = 0;
    for (const r of rows) {
      sum += r.amount;
      if (sum > TAX_FREE_THRESHOLD) return r.date;
    }
    return null;
  }

  private async yearWarnings(state: YearState, total: number, now: Date): Promise<TaxWarning[]> {
    const { year, settings, rows } = state;
    const out: TaxWarning[] = [];
    const start = settings.businessStartDate;
    const jan1 = vnDate(year, 1, 1);

    if (!settings.confirmed) {
      out.push({
        code: 'SETTINGS_UNCONFIRMED',
        level: 'error',
        message: 'Chưa xác nhận thông tin người nộp thuế. Kiểm tra và lưu thiết lập để hệ thống bắt đầu tự lập tờ khai.',
      });
    }
    if (state.obligations.length && !settings.bankAccountsNotifiedAt) {
      out.push({
        code: 'BANK_ACCOUNTS_NOT_NOTIFIED',
        level: 'warning',
        message:
          'Chưa ghi nhận ngày nộp mẫu 01/BK-STK (thông báo số tài khoản). Hộ mới kinh doanh nộp mẫu này cùng lần khai đầu tiên; tài khoản cá nhân dùng nhận tiền bán hàng cũng phải khai.',
      });
    }

    const crossed = this.crossingDate(rows);
    if (crossed) {
      const quarterEnd = vnDate(year, quarterOf(crossed) * 3 + 1, 0);
      const invoiceDeadline = nextWorkingDay(new Date(quarterEnd.getTime() + 30 * DAY_MS));
      out.push({
        code: 'THRESHOLD_CROSSED',
        level: 'warning',
        message: `Doanh thu luỹ kế vượt 1 tỷ ngày ${formatVnDay(crossed)}: phải khai thuế theo quý (mẫu 01/CNKD), nộp thuế GTGT, TNCN và đăng ký dùng hoá đơn điện tử trước ${formatVnDay(invoiceDeadline)} nếu chưa đăng ký.`,
      });
      if (state.obligations.some((o) => o.firstOverThreshold)) {
        out.push({
          code: 'FIRST_QUARTER_SCOPE',
          level: 'warning',
          message:
            settings.firstQuarterScope === FirstQuarterScope.CUMULATIVE
              ? 'Quý đầu tiên vượt 1 tỷ đang khai gộp doanh thu từ đầu năm (theo thiết lập). Xác nhận cách khai với cơ quan thuế trước khi nộp.'
              : 'Quý đầu tiên vượt 1 tỷ đang chỉ khai doanh thu của quý đó. Văn bản chưa nói rõ có phải khai gộp các quý trước không — xác nhận với cơ quan thuế trước khi nộp, đổi được trong Thiết lập.',
        });
      }
    } else if (total >= TAX_FREE_THRESHOLD * 0.8) {
      out.push({
        code: 'THRESHOLD_NEAR',
        level: 'warning',
        message: `Doanh thu năm đã đạt ${Math.floor((total / TAX_FREE_THRESHOLD) * 100)}% mức 1 tỷ, còn ${money(TAX_FREE_THRESHOLD - total)} nữa là phải khai và nộp thuế theo quý.`,
      });
    }
    if (total > QUARTERLY_LIMIT) {
      out.push({ code: 'MONTHLY_REQUIRED', level: 'error', message: 'Doanh thu trên 50 tỷ phải khai theo tháng — hệ thống chưa hỗ trợ kỳ tháng.' });
    }
    if (total > REVENUE_METHOD_LIMIT || state.previousYearRevenue > REVENUE_METHOD_LIMIT) {
      const previous = state.previousYearRevenue > REVENUE_METHOD_LIMIT;
      out.push({
        code: 'INCOME_METHOD',
        level: previous ? 'error' : 'warning',
        message: previous
          ? 'Doanh thu năm trước trên 3 tỷ nên năm nay TNCN phải tính theo thu nhập (doanh thu − chi phí). Hệ thống chỉ tính theo doanh thu — cột TNCN trên tờ khai không dùng được, hãy làm việc với kế toán.'
          : 'Doanh thu năm vượt 3 tỷ: từ năm sau TNCN phải tính theo thu nhập (doanh thu − chi phí), hệ thống chưa hỗ trợ cách tính này.',
      });
    }

    // Nhập tay doanh thu Shopee trong khi đơn Shopee đã đồng bộ → tính hai lần.
    for (const channel of TAX_CHANNELS) {
      const own = rows.filter((r) => r.channel === channel);
      const months = (type: LedgerRow['type']) => new Set(own.filter((r) => r.type === type).map((r) => vnParts(r.date).month));
      const sales = months('SALE');
      const both = [...months('EXTERNAL')].filter((m) => sales.has(m)).sort((a, b) => a - b);
      if (both.length) {
        out.push({
          code: 'DOUBLE_COUNT',
          level: 'error',
          message: `Tháng ${both.join(', ')} có cả đơn ${CHANNEL_LABELS[channel]} đã đồng bộ lẫn doanh thu ${CHANNEL_LABELS[channel]} nhập tay — có thể đang tính hai lần. Xoá bớt ở trang Doanh thu ngoài sàn nếu trùng.`,
        });
      }
    }

    const end = new Date(Math.min(now.getTime(), vnDate(year + 1, 1, 1).getTime()));
    const from = start > jan1 ? start : jan1;
    const rules = rulesOf(settings);
    const [shipping, invoiced, before] = await Promise.all([
      this.revenue.countShipping(end, from),
      this.revenue.issuedInvoiceTotal(from, end),
      vnParts(start).year === year && start > jan1
        ? this.revenue.buildLedger(jan1, start, jan1, rules)
        : Promise.resolve([] as LedgerRow[]),
    ]);
    if (shipping) {
      out.push({
        code: 'ORDERS_SHIPPING',
        level: 'info',
        message: `${shipping} đơn đang ở trạng thái Đang giao chưa được tính. Đơn nào đã giao xong thì cập nhật sang Đã giao trước khi chốt tờ khai.`,
      });
    }
    if (invoiced > total) {
      out.push({
        code: 'INVOICE_OVER_REVENUE',
        level: 'error',
        message: `Hoá đơn điện tử đã phát hành (${money(invoiced)}) lớn hơn doanh thu ghi nhận (${money(total)}). Cơ quan thuế đối chiếu hai số này — tìm phần doanh thu còn thiếu trước khi nộp.`,
      });
    }
    const beforeTotal = sumAmounts(before);
    if (beforeTotal > 0) {
      out.push({
        code: 'REVENUE_BEFORE_START',
        level: 'warning',
        message: `${money(beforeTotal)} doanh thu phát sinh trong năm trước ngày bắt đầu kinh doanh (${formatVnDay(start)}) không nằm trong tờ khai. Hỏi cơ quan thuế cách kê khai phần này.`,
      });
    }
    const estimated = rows.filter((r) => r.dateEstimated).length;
    if (estimated) {
      out.push({
        code: 'DATE_ESTIMATED',
        level: 'info',
        message: `${estimated} đơn không có ngày giao (đơn sàn hoặc đơn cũ) nên đang tính theo ngày đặt hàng.`,
      });
    }
    return out;
  }

  // ─── Tờ khai ─────────────────────────────────────────────────────────────

  private async findOrFail(id: string): Promise<LeanDeclaration> {
    if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Không tìm thấy tờ khai');
    const doc = await this.declarationModel.findById(id).lean<LeanDeclaration>().exec();
    if (!doc) throw new NotFoundException('Không tìm thấy tờ khai');
    return doc;
  }

  private latestOf(periodKey: string): Promise<LeanDeclaration | null> {
    return this.declarationModel.findOne({ periodKey }).sort({ amendmentNo: -1 }).lean<LeanDeclaration>().exec();
  }

  async getDeclaration(id: string, now = new Date()) {
    const d = await this.findOrFail(id);
    const [state, versions, adjustments] = await Promise.all([
      this.loadYear(d.year),
      this.declarationModel
        .find({ periodKey: d.periodKey })
        .sort({ amendmentNo: 1 })
        .lean<LeanDeclaration[]>()
        .exec(),
      this.adjustmentModel.find({ date: { $gte: d.periodFrom, $lt: d.periodTo } }).sort({ date: 1 }).lean().exec(),
    ]);
    const obligation = state.obligations.find((o) => o.periodKey === d.periodKey);
    const isLatest = versions[versions.length - 1]._id.equals(d._id);
    const actorIds = [...new Set(d.history.map((h) => h.by))].filter((x) => Types.ObjectId.isValid(x));
    const staff = await this.staffModel.find({ _id: { $in: actorIds } }).select('name').lean().exec();
    const names = new Map(staff.map((s) => [String(s._id), s.name]));
    const paidBefore = versions
      .filter((v) => v.amendmentNo < d.amendmentNo)
      .reduce((s, v) => s + (v.payment?.amount ?? 0), 0);

    return {
      ...d,
      // Bản nháp luôn in theo thiết lập hiện tại; tờ khai đã nộp giữ nguyên thông tin lúc nộp.
      ...(d.status === TaxDeclarationStatus.DRAFT
        ? { taxpayer: state.settings.taxpayer, locationCode: state.settings.locationCode }
        : {}),
      formLabel: FORM_LABELS[d.formType],
      daysLeft: daysUntil(d.deadline, now),
      ended: now >= d.periodTo,
      isLatest,
      settingsConfirmed: state.settings.confirmed,
      bankAccounts: state.settings.bankAccounts,
      obsolete: !obligation,
      drift: obligation && isLatest ? this.drift(d, this.computePeriod(state, obligation, d.withheldOverride)) : null,
      fieldGroups: d.lines.map((l) => ({
        rowCode: d.formType === TaxFormType.TKN_CNKD ? tknRowCode(l.activity) : `${l.activity === TaxActivity.FIXED ? 'I' : 'II'}.(${CNKD_ROW_LETTER[l.group]})`,
        activityLabel: ACTIVITY_LABELS[l.activity],
        groupCode: INDUSTRY_GROUPS[l.group].code,
        groupLabel: INDUSTRY_GROUPS[l.group].label,
        fields: lineFields(d.formType, l),
      })),
      pitReductionRate: d.totals.pitReduction > 0 ? PIT_REDUCTION.rate : 0,
      canRefund: this.canRefund(d),
      paidBefore,
      amountDue: Math.max(0, d.totals.payable - paidBefore - (d.payment?.amount ?? 0)),
      versions: versions.map((v) => ({ _id: v._id, amendmentNo: v.amendmentNo, status: v.status })),
      adjustments,
      history: d.history.map((h) => ({ ...h, byName: h.by === SYSTEM_ACTOR ? 'Hệ thống' : names.get(h.by) ?? 'Nhân viên' })),
    };
  }

  async getLedger(id: string): Promise<LedgerRow[]> {
    await this.findOrFail(id);
    const doc = await this.declarationModel.findById(id).select('+ledger').lean<LeanDeclaration>().exec();
    return doc?.ledger ?? [];
  }

  /** Lập tờ khai cho một kỳ. Gọi lại nhiều lần vẫn chỉ có một bản (khoá duy nhất kỳ + lần bổ sung). */
  async createDeclaration(periodKey: string, actor: string): Promise<{ declaration: LeanDeclaration; created: boolean }> {
    const existing = await this.latestOf(periodKey);
    if (existing) return { declaration: existing, created: false };
    const parsed = parsePeriodKey(periodKey);
    if (!parsed) throw new BadRequestException('Kỳ khai không hợp lệ');
    const state = await this.loadYear(parsed.year);
    const obligation = state.obligations.find((o) => o.periodKey === periodKey);
    if (!obligation) throw new BadRequestException('Theo doanh thu hiện tại, hộ kinh doanh không phải khai kỳ này');
    try {
      const doc = await this.declarationModel.create({
        ...this.snapshot(state, obligation, this.computePeriod(state, obligation)),
        amendmentNo: 0,
        history: [{ at: new Date(), by: actor, action: 'CREATED' }],
      });
      await this.log(actor, 'TAX_DECLARATION_CREATE', doc._id, { periodKey });
      return { declaration: doc.toObject() as LeanDeclaration, created: true };
    } catch (e) {
      const raced = isDuplicateKey(e) ? await this.latestOf(periodKey) : null;
      if (raced) return { declaration: raced, created: false };
      throw e;
    }
  }

  async recalculate(id: string, actor: string): Promise<void> {
    const d = await this.findOrFail(id);
    this.assertDraft(d);
    const state = await this.loadYear(d.year);
    const obligation = state.obligations.find((o) => o.periodKey === d.periodKey);
    if (!obligation) throw new BadRequestException(this.obsoleteMessage(d));
    const snapshot = this.snapshot(state, obligation, this.computePeriod(state, obligation, d.withheldOverride));
    const before = this.periodRevenue(d);
    const after = this.periodRevenue(snapshot);
    await this.transition(d, TaxDeclarationStatus.DRAFT, {
      $set: { ...snapshot, ...(this.canRefund(snapshot) ? {} : { refund: { mode: 'NONE' } }) },
      $push: {
        history: {
          at: new Date(),
          by: actor,
          action: 'RECALCULATED',
          ...(after !== before ? { note: `Doanh thu ${money(before)} → ${money(after)}` } : {}),
        },
      },
    });
  }

  async updateDraft(id: string, dto: UpdateTaxDeclarationDto, staffId: string): Promise<void> {
    const d = await this.findOrFail(id);
    this.assertDraft(d);
    const set: Record<string, unknown> = {};
    if (dto.note !== undefined) set.note = dto.note;
    if (dto.refund) {
      if (dto.refund.mode !== 'NONE' && !this.canRefund(d)) {
        throw new BadRequestException('Kỳ này không có thuế sàn đã nộp thay để hoàn hoặc bù trừ');
      }
      if (dto.refund.mode === 'REFUND' && !(dto.refund.holder && dto.refund.number && dto.refund.bank)) {
        throw new BadRequestException('Nhập đủ chủ tài khoản, số tài khoản và ngân hàng để nhận tiền hoàn');
      }
      set.refund = dto.refund.mode === 'REFUND' ? dto.refund : { mode: dto.refund.mode };
    }
    const override = dto.withheldOverride;
    if (override && d.formType !== TaxFormType.TKN_CNKD) {
      throw new BadRequestException('Mẫu 01/CNKD không kê thuế do sàn khấu trừ');
    }
    if (Object.keys(set).length) await this.transition(d, TaxDeclarationStatus.DRAFT, { $set: set });
    if (override !== undefined) {
      await this.transition(
        d,
        TaxDeclarationStatus.DRAFT,
        override ? { $set: { withheldOverride: override } } : { $unset: { withheldOverride: 1 } },
      );
      await this.recalculate(id, staffId);
    }
    await this.log(staffId, 'TAX_DECLARATION_UPDATE', d._id, dto as Record<string, unknown>);
  }

  async deleteDraft(id: string, staffId: string): Promise<void> {
    const d = await this.findOrFail(id);
    this.assertDraft(d);
    if (d.submission) throw new BadRequestException('Tờ khai này từng được nộp nên không xoá được');
    const res = await this.declarationModel.deleteOne({ _id: d._id, status: TaxDeclarationStatus.DRAFT }).exec();
    if (!res.deletedCount) throw new ConflictException('Tờ khai vừa được thay đổi, vui lòng tải lại');
    await this.log(staffId, 'TAX_DECLARATION_DELETE', d._id, { periodKey: d.periodKey, amendmentNo: d.amendmentNo });
  }

  // ─── Điều chỉnh doanh thu ────────────────────────────────────────────────

  async addAdjustment(id: string, dto: CreateTaxAdjustmentDto, staffId: string): Promise<void> {
    const d = await this.findOrFail(id);
    this.assertDraft(d);
    const date = parseVnDay(dto.date);
    if (date < d.periodFrom || date >= d.periodTo) {
      const last = new Date(d.periodTo.getTime() - DAY_MS);
      throw new BadRequestException(`Ngày điều chỉnh phải trong kỳ ${formatVnDay(d.periodFrom)} – ${formatVnDay(last)}`);
    }
    await this.adjustmentModel.create({ ...dto, date, createdBy: staffId });
    await this.log(staffId, 'TAX_ADJUSTMENT_CREATE', d._id, dto as unknown as Record<string, unknown>);
    await this.recalculateIfDue(d, staffId);
  }

  async removeAdjustment(id: string, adjustmentId: string, staffId: string): Promise<void> {
    const d = await this.findOrFail(id);
    this.assertDraft(d);
    if (!Types.ObjectId.isValid(adjustmentId)) throw new NotFoundException('Không tìm thấy điều chỉnh');
    const removed = await this.adjustmentModel
      .findOneAndDelete({ _id: adjustmentId, date: { $gte: d.periodFrom, $lt: d.periodTo } })
      .lean()
      .exec();
    if (!removed) throw new NotFoundException('Không tìm thấy điều chỉnh');
    await this.log(staffId, 'TAX_ADJUSTMENT_DELETE', d._id, {
      date: removed.date,
      channel: removed.channel,
      amount: removed.amount,
      note: removed.note,
    });
    await this.recalculateIfDue(d, staffId);
  }

  /** Điều chỉnh có thể đẩy doanh thu qua mốc 1 tỷ làm kỳ này không còn phải khai — khi đó giữ nguyên
   * bản nháp, giao diện báo `obsolete` để admin chuyển sang tờ khai quý. */
  private async recalculateIfDue(d: LeanDeclaration, actor: string): Promise<void> {
    const state = await this.loadYear(d.year);
    if (state.obligations.some((o) => o.periodKey === d.periodKey)) await this.recalculate(String(d._id), actor);
  }

  // ─── Nộp và sau khi nộp ──────────────────────────────────────────────────

  async submit(id: string, dto: SubmitTaxDeclarationDto, staffId: string, now = new Date()): Promise<void> {
    const d = await this.findOrFail(id);
    this.assertDraft(d);
    const settings = await this.getSettings();
    if (!settings.confirmed) throw new BadRequestException('Xác nhận thông tin người nộp thuế trong Thiết lập trước khi nộp');
    if (now < d.periodTo) throw new BadRequestException('Kỳ khai chưa kết thúc nên chưa nộp được');
    if (new Date(dto.computedAt).getTime() !== d.computedAt.getTime()) {
      throw new ConflictException('Số liệu tờ khai vừa được tính lại. Tải lại trang và kiểm tra trước khi ghi nhận.');
    }
    const submittedAt = parseVnDay(dto.submittedAt);
    if (submittedAt > now || submittedAt < d.periodTo) {
      throw new BadRequestException('Ngày nộp phải sau khi kết thúc kỳ khai và không ở tương lai');
    }
    const state = await this.loadYear(d.year);
    if (!state.obligations.some((o) => o.periodKey === d.periodKey)) throw new BadRequestException(this.obsoleteMessage(d));

    await this.transition(
      d,
      TaxDeclarationStatus.DRAFT,
      {
        $set: {
          status: TaxDeclarationStatus.SUBMITTED,
          taxpayer: settings.taxpayer,
          locationCode: settings.locationCode,
          submission: {
            submittedAt,
            transactionCode: dto.transactionCode.trim(),
            channel: dto.channel,
            note: dto.note ?? '',
            by: staffId,
          },
        },
        $unset: { resultNote: 1 },
        $push: { history: { at: now, by: staffId, action: 'SUBMITTED', note: `Mã giao dịch ${dto.transactionCode.trim()}` } },
      },
      { computedAt: d.computedAt },
    );
    await this.log(staffId, 'TAX_DECLARATION_SUBMIT', d._id, { periodKey: d.periodKey, transactionCode: dto.transactionCode });
  }

  async setResult(id: string, dto: TaxResultDto, staffId: string): Promise<void> {
    const d = await this.findOrFail(id);
    await this.transition(d, TaxDeclarationStatus.SUBMITTED, {
      $set: { status: dto.result, resultNote: dto.note ?? '' },
      $push: { history: { at: new Date(), by: staffId, action: dto.result, note: dto.note } },
    });
    await this.log(staffId, `TAX_DECLARATION_${dto.result}`, d._id, { periodKey: d.periodKey, note: dto.note });
  }

  /** Mở lại để sửa: bị cơ quan thuế từ chối, hoặc admin ghi nhận nộp nhầm. */
  async reopen(id: string, staffId: string): Promise<void> {
    const d = await this.findOrFail(id);
    if (d.status !== TaxDeclarationStatus.REJECTED && d.status !== TaxDeclarationStatus.SUBMITTED) {
      throw new BadRequestException('Chỉ mở lại được tờ khai đang chờ kết quả hoặc bị từ chối');
    }
    if (d.payment) throw new BadRequestException('Đã ghi nhận nộp tiền cho tờ khai này — hãy lập tờ khai bổ sung');
    await this.transition(d, d.status, {
      $set: { status: TaxDeclarationStatus.DRAFT },
      $push: { history: { at: new Date(), by: staffId, action: 'REOPENED' } },
    });
    await this.log(staffId, 'TAX_DECLARATION_REOPEN', d._id, { periodKey: d.periodKey });
  }

  /** Khai bổ sung lần n: bản mới tính theo dữ liệu hiện tại, bản đã nộp giữ nguyên. */
  async amend(id: string, staffId: string): Promise<LeanDeclaration> {
    const d = await this.findOrFail(id);
    if (!isFiledStatus(d.status)) {
      throw new BadRequestException('Chỉ lập tờ khai bổ sung cho tờ khai đã nộp');
    }
    const latest = await this.latestOf(d.periodKey);
    if (!latest || !latest._id.equals(d._id)) throw new ConflictException('Kỳ này đã có tờ khai bổ sung mới hơn');
    const state = await this.loadYear(d.year);
    const obligation = state.obligations.find((o) => o.periodKey === d.periodKey);
    if (!obligation) throw new BadRequestException(this.obsoleteMessage(d));
    try {
      const doc = await this.declarationModel.create({
        ...this.snapshot(state, obligation, this.computePeriod(state, obligation, d.withheldOverride)),
        withheldOverride: d.withheldOverride,
        refund: d.refund,
        amendmentNo: d.amendmentNo + 1,
        history: [{ at: new Date(), by: staffId, action: 'CREATED', note: `Bổ sung lần ${d.amendmentNo + 1}` }],
      });
      await this.log(staffId, 'TAX_DECLARATION_AMEND', doc._id, { periodKey: d.periodKey, amendmentNo: doc.amendmentNo });
      return doc.toObject() as LeanDeclaration;
    } catch (e) {
      if (isDuplicateKey(e)) throw new ConflictException('Kỳ này đã có tờ khai bổ sung mới hơn');
      throw e;
    }
  }

  async recordPayment(id: string, dto: TaxPaymentDto, staffId: string): Promise<void> {
    const d = await this.findOrFail(id);
    if (!isFiledStatus(d.status)) {
      throw new BadRequestException('Ghi nhận nộp tiền sau khi đã nộp tờ khai');
    }
    if (d.totals.payable <= 0) throw new BadRequestException('Tờ khai này không phát sinh số thuế phải nộp');
    const paidAt = parseVnDay(dto.paidAt);
    if (paidAt > new Date()) throw new BadRequestException('Ngày nộp tiền không được ở tương lai');
    await this.transition(d, d.status, {
      $set: { payment: { paidAt, amount: dto.amount, reference: dto.reference ?? '', by: staffId } },
      $push: { history: { at: new Date(), by: staffId, action: 'PAID', note: money(dto.amount) } },
    });
    await this.log(staffId, 'TAX_PAYMENT_RECORD', d._id, { periodKey: d.periodKey, ...dto });
  }

  // ─── Trợ giúp ────────────────────────────────────────────────────────────

  private assertDraft(d: LeanDeclaration) {
    if (d.status !== TaxDeclarationStatus.DRAFT) throw new BadRequestException('Tờ khai đã nộp, không sửa trực tiếp được');
  }

  /** Hoàn / bù trừ chỉ làm ở tờ khai cuối năm, khi sàn đã nộp thay mà cả năm không quá 1 tỷ. */
  private canRefund(d: Pick<TaxDeclaration, 'formType' | 'periodType' | 'totals'>): boolean {
    return (
      d.formType === TaxFormType.TKN_CNKD &&
      (d.periodType === 'YEAR' || d.periodType === 'H2') &&
      d.totals.overpaidVat + d.totals.overpaidPit > 0
    );
  }

  private obsoleteMessage(d: LeanDeclaration): string {
    return d.formType === TaxFormType.TKN_CNKD
      ? 'Doanh thu năm đã vượt 1 tỷ nên kỳ này không còn dùng thông báo doanh thu. Lập tờ khai quý ở trang Khai báo thuế.'
      : 'Theo doanh thu hiện tại, hộ kinh doanh không phải khai kỳ này.';
  }

  /** Cập nhật có điều kiện trạng thái — hai người thao tác cùng lúc thì người sau nhận lỗi 409. */
  private async transition(
    d: LeanDeclaration,
    from: TaxDeclarationStatus,
    update: UpdateQuery<TaxDeclarationDocument>,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    const res = await this.declarationModel.updateOne({ _id: d._id, status: from, ...extra }, update).exec();
    if (!res.matchedCount) throw new ConflictException('Tờ khai vừa được thay đổi, vui lòng tải lại trang');
  }

  private log(actor: string, action: string, targetId: Types.ObjectId, afterData: Record<string, unknown>) {
    return this.audit.log({
      actorId: actor,
      actorType: 'staff',
      action,
      module: TAX_AUDIT_MODULE,
      targetId: String(targetId),
      afterData,
    });
  }
}

/** Dữ liệu tĩnh cho form thiết lập ở admin. */
export const TAX_OPTIONS = {
  channels: TAX_CHANNELS.map((c) => ({ value: c, label: CHANNEL_LABELS[c] })),
  activities: Object.values(TaxActivity).map((a) => ({ value: a, label: ACTIVITY_LABELS[a] })),
  groups: Object.values(TaxIndustryGroup).map((g) => ({ value: g, ...INDUSTRY_GROUPS[g] })),
};
