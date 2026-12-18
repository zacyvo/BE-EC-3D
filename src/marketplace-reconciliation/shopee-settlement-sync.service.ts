import { ConflictException, HttpStatus, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { ShopeeOpenApiAuthService } from '../shopee-sync/open-api/shopee-open-api-auth.service';
import { ShopeeOpenApiConfigService } from '../shopee-sync/open-api/shopee-open-api.config';
import {
  PAYMENT_LIST_MAX_RANGE_S,
  ShopeeOpenApiCallError,
  ShopeeOpenApiService,
} from '../shopee-sync/open-api/shopee-open-api.service';
import { ShopeeSyncConfigService } from '../shopee-sync/shopee-sync.config';
import { ShopeeSyncErrorCode } from '../shopee-sync/shopee-sync.constants';
import { ShopeeSyncException } from '../shopee-sync/shopee-sync.exceptions';
import {
  AUTO_LOOKBACK_DAYS,
  ReconciliationChannel,
  ReconciliationRunStatus,
  RUN_STALE_MS,
} from './reconciliation.constants';
import { optNum, settlementFieldsFromEscrow, timeWindows, walletFieldsFromShopee } from './reconciliation.util';
import {
  MarketplaceReconciliationRun,
  MarketplaceReconciliationRunDocument,
} from './schemas/marketplace-reconciliation-run.schema';
import { MarketplaceSettlement, MarketplaceSettlementDocument } from './schemas/marketplace-settlement.schema';
import {
  MarketplaceWalletTransaction,
  MarketplaceWalletTransactionDocument,
} from './schemas/marketplace-wallet-transaction.schema';

const CHANNEL = ReconciliationChannel.SHOPEE;
/** Chặn vòng lặp vô hạn nếu Shopee cứ trả more=true. */
const MAX_PAGES_PER_WINDOW = 200;
const MAX_FAILURES_KEPT = 50;
const isDuplicateKey = (e: unknown) => (e as { code?: number })?.code === 11000;

interface EscrowEntry {
  payoutAmount: number;
  releasedAt: Date;
}

/**
 * Lấy dữ liệu thanh toán Shopee về hệ thống:
 *   payment/get_escrow_list (theo thời điểm tiền về, cửa sổ 14 ngày) → payment/get_escrow_detail
 *   cho đơn mới / đổi số → payment/get_wallet_transaction_list (cùng khoảng thời gian).
 * Chỉ ghi vào marketplace_settlements / marketplace_wallet_transactions — không sửa đơn hàng.
 */
@Injectable()
export class ShopeeSettlementSyncService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ShopeeSettlementSyncService.name);
  private timers: NodeJS.Timeout[] = [];

  constructor(
    @InjectModel(MarketplaceSettlement.name) private readonly settlementModel: Model<MarketplaceSettlementDocument>,
    @InjectModel(MarketplaceWalletTransaction.name) private readonly walletModel: Model<MarketplaceWalletTransactionDocument>,
    @InjectModel(MarketplaceReconciliationRun.name) private readonly runModel: Model<MarketplaceReconciliationRunDocument>,
    private readonly syncConfig: ShopeeSyncConfigService,
    private readonly apiConfig: ShopeeOpenApiConfigService,
    private readonly auth: ShopeeOpenApiAuthService,
    private readonly api: ShopeeOpenApiService,
    private readonly configService: ConfigService,
  ) {}

  /** Giờ giữa hai lượt tự động; 0 = tắt. */
  autoSyncHours(): number {
    const v = Number(this.configService.get<string>('SHOPEE_RECONCILIATION_AUTO_SYNC_HOURS', '6'));
    return Number.isFinite(v) && v > 0 ? v : 0;
  }

  onModuleInit(): void {
    const hours = this.autoSyncHours();
    if (!hours || process.env.NODE_ENV === 'test') return;
    this.timers.push(setTimeout(() => void this.runScheduled(), 3 * 60_000));
    this.timers.push(setInterval(() => void this.runScheduled(), hours * 3600_000));
    this.logger.log(`Đối soát Shopee: tự lấy tiền về ${AUTO_LOOKBACK_DAYS} ngày gần nhất mỗi ${hours} giờ`);
  }

  onModuleDestroy(): void {
    for (const t of this.timers) clearTimeout(t);
  }

  /** Admin "Lấy dữ liệu từ Shopee" — chạy nền, trả về lượt đang RUNNING. */
  async start(staffId: string, range: { from: Date; to: Date }, force: boolean): Promise<MarketplaceReconciliationRunDocument> {
    if (!this.syncConfig.get().enabled) {
      throw new ShopeeSyncException(ShopeeSyncErrorCode.SHOPEE_SYNC_DISABLED, 'Đồng bộ Shopee hiện đang tắt', HttpStatus.SERVICE_UNAVAILABLE);
    }
    await this.auth.requireConnected();
    const run = await this.acquireRun({ ...range, automatic: false, force, startedBy: staffId });
    if (!run) throw new ConflictException('Đang có một lượt lấy dữ liệu đối soát chạy — vui lòng chờ ít phút');
    void this.execute(run);
    return run;
  }

  private async runScheduled(): Promise<void> {
    try {
      if (!this.syncConfig.get().enabled || this.apiConfig.configErrors().length) return;
      if (!(await this.auth.statusView()).connected) return;
      const to = new Date();
      const from = new Date(to.getTime() - AUTO_LOOKBACK_DAYS * 86_400_000);
      const run = await this.acquireRun({ from, to, automatic: true, force: false });
      if (run) await this.execute(run);
    } catch (err) {
      this.logger.error(`Đối soát Shopee tự động lỗi: ${(err as Error)?.message}`);
    }
  }

  /** null = đang có lượt khác chạy (index duy nhất trên lượt RUNNING). Lượt mất nhịp quá lâu bị đánh FAILED trước. */
  async acquireRun(input: {
    from: Date;
    to: Date;
    automatic: boolean;
    force: boolean;
    startedBy?: string;
  }): Promise<MarketplaceReconciliationRunDocument | null> {
    await this.failStaleRuns();
    try {
      return await this.runModel.create({
        channel: CHANNEL,
        status: ReconciliationRunStatus.RUNNING,
        rangeFrom: input.from,
        rangeTo: input.to,
        automatic: input.automatic,
        force: input.force,
        ...(input.startedBy ? { startedBy: new Types.ObjectId(input.startedBy) } : {}),
      });
    } catch (err) {
      if (isDuplicateKey(err)) return null;
      throw err;
    }
  }

  async failStaleRuns(now = new Date()): Promise<void> {
    await this.runModel
      .updateMany(
        { channel: CHANNEL, status: ReconciliationRunStatus.RUNNING, updatedAt: { $lt: new Date(now.getTime() - RUN_STALE_MS) } },
        { $set: { status: ReconciliationRunStatus.FAILED, errorMessage: 'Bị gián đoạn (máy chủ khởi động lại giữa chừng)', finishedAt: now } },
      )
      .exec();
  }

  /** Chạy một lượt đã giữ khoá. Không ném lỗi: kết quả nằm trên bản ghi lượt. */
  async execute(run: MarketplaceReconciliationRunDocument): Promise<void> {
    try {
      const entries = await this.listEscrow(run);
      run.settlementCount = entries.size;
      await this.storeSettlements(run, entries);
      try {
        run.walletCount = await this.syncWallet(run);
      } catch (err) {
        // Ví chỉ dành cho shop nội địa và cần quyền riêng — thiếu thì phần tiền đơn vẫn dùng được.
        run.walletError = (err as Error)?.message ?? 'Không lấy được giao dịch ví';
      }
      run.status = ReconciliationRunStatus.COMPLETED;
    } catch (err) {
      run.status = ReconciliationRunStatus.FAILED;
      run.errorMessage = (err as Error)?.message ?? 'Lỗi không xác định';
      this.logger.error(`Đối soát Shopee ${run._id} thất bại: ${run.errorMessage}`);
    } finally {
      run.finishedAt = new Date();
      await run.save().catch((e) => this.logger.error(`Không lưu được lượt đối soát ${run._id}: ${(e as Error)?.message}`));
    }
  }

  /** Mọi đơn Shopee báo đã chuyển tiền trong [rangeFrom, rangeTo]. */
  private async listEscrow(run: MarketplaceReconciliationRunDocument): Promise<Map<string, EscrowEntry>> {
    const out = new Map<string, EscrowEntry>();
    const windows = timeWindows(seconds(run.rangeFrom), seconds(run.rangeTo), PAYMENT_LIST_MAX_RANGE_S);
    for (const [from, to] of windows) {
      for (let pageNo = 1; pageNo <= MAX_PAGES_PER_WINDOW; pageNo++) {
        await this.heartbeat(run);
        const page = await this.api.getEscrowList({ releaseTimeFrom: from, releaseTimeTo: to, pageNo });
        for (const e of page.escrow_list ?? []) {
          if (!e.order_sn) continue;
          const releaseS = optNum(e.escrow_release_time) ?? to;
          out.set(e.order_sn, { payoutAmount: optNum(e.payout_amount) ?? 0, releasedAt: new Date(releaseS * 1000) });
        }
        if (!page.more || !(page.escrow_list ?? []).length) break;
      }
    }
    return out;
  }

  private async storeSettlements(run: MarketplaceReconciliationRunDocument, entries: Map<string, EscrowEntry>): Promise<void> {
    const sns = Array.from(entries.keys());
    const existing = new Map(
      (
        await this.settlementModel
          .find({ channel: CHANNEL, orderSn: { $in: sns } })
          .select('orderSn payoutAmount releasedAt hasDetail')
          .lean()
          .exec()
      ).map((s) => [s.orderSn, s]),
    );

    let i = 0;
    for (const [orderSn, entry] of entries) {
      if (++i % 20 === 0) await this.heartbeat(run);
      const prev = existing.get(orderSn);
      const set: Record<string, unknown> = { releasedAt: entry.releasedAt, payoutAmount: entry.payoutAmount };
      const needDetail =
        run.force ||
        !prev ||
        !prev.hasDetail ||
        prev.payoutAmount !== entry.payoutAmount ||
        new Date(prev.releasedAt).getTime() !== entry.releasedAt.getTime();

      if (needDetail) {
        try {
          const detail = await this.api.getEscrowDetail(orderSn);
          Object.assign(set, settlementFieldsFromEscrow(detail), { detailFetchedAt: new Date(), detailError: null });
          run.detailFetched += 1;
        } catch (err) {
          if (err instanceof ShopeeOpenApiCallError && err.isFatal) throw err;
          const message = (err as Error)?.message ?? 'Lỗi không xác định';
          set.detailError = message;
          set.hasDetail = false; // lượt sau lấy lại, kể cả khi số tiền không đổi
          if (run.failures.length < MAX_FAILURES_KEPT) run.failures.push({ orderSn, message });
        }
      }

      const res = await this.settlementModel
        .updateOne({ channel: CHANNEL, orderSn }, { $set: set, $setOnInsert: { channel: CHANNEL, orderSn } }, { upsert: true })
        .exec();
      if (res.upsertedCount) run.newCount += 1;
    }
  }

  private async syncWallet(run: MarketplaceReconciliationRunDocument): Promise<number> {
    let count = 0;
    const windows = timeWindows(seconds(run.rangeFrom), seconds(run.rangeTo), PAYMENT_LIST_MAX_RANGE_S);
    for (const [from, to] of windows) {
      // SDK cộng đồng ghi page_no ví bắt đầu từ 0 (khác escrow_list). Trang trùng không sao vì ghi theo transaction_id.
      let pageNo = 0;
      for (let pages = 0; pages < MAX_PAGES_PER_WINDOW; pages++, pageNo++) {
        await this.heartbeat(run);
        let page;
        try {
          page = await this.api.getWalletTransactionList({ createTimeFrom: from, createTimeTo: to, pageNo });
        } catch (err) {
          if (pageNo === 0 && err instanceof ShopeeOpenApiCallError && err.errorClass === 'PERMANENT') {
            pageNo = 0; // thử lại từ trang 1 ở vòng sau (pageNo++)
            continue;
          }
          throw err;
        }
        const list = page.transaction_list ?? [];
        for (const tx of list) {
          const fields = walletFieldsFromShopee(tx);
          await this.walletModel
            .updateOne(
              { channel: CHANNEL, transactionId: fields.transactionId },
              { $set: fields, $setOnInsert: { channel: CHANNEL } },
              { upsert: true },
            )
            .exec();
          count += 1;
        }
        if (!page.more || !list.length) break;
      }
    }
    return count;
  }

  private async heartbeat(run: MarketplaceReconciliationRunDocument): Promise<void> {
    // updatedAt (timestamps) là nhịp sống mà failStaleRuns xem.
    await this.runModel.updateOne({ _id: run._id }, { $set: { heartbeatAt: new Date() } }).exec();
  }
}

const seconds = (d: Date) => Math.floor(d.getTime() / 1000);
