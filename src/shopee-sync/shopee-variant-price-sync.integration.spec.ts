import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import mongoose, { Connection, Model, Types } from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { AuditService } from '../audit/audit.service';
import { Category, CategoryDocument, CategorySchema } from '../categories/schemas/category.schema';
import { Product, ProductDocument, ProductSchema } from '../products/schemas/product.schema';
import { ProductsService } from '../products/products.service';
import { MarketplaceProduct, MarketplaceProductDocument, MarketplaceProductSchema } from './schemas/marketplace-product.schema';
import { MarketplaceVariant, MarketplaceVariantDocument, MarketplaceVariantSchema } from './schemas/marketplace-variant.schema';
import { MarketplaceProductImage, MarketplaceProductImageDocument, MarketplaceProductImageSchema } from './schemas/marketplace-product-image.schema';
import { ShopeeSyncItem, ShopeeSyncItemDocument, ShopeeSyncItemSchema } from './schemas/shopee-sync-item.schema';
import { ShopeeSyncMode, ShopeeSyncSession, ShopeeSyncSessionDocument, ShopeeSyncSessionSchema } from './schemas/shopee-sync-session.schema';
import { MarketplaceProductUploadDto } from './dto/marketplace-product-upload.dto';
import { ShopeeSyncConfigService } from './shopee-sync.config';
import { ShopeeCatalogPublishService } from './shopee-catalog-publish.service';
import { ShopeeSyncService } from './shopee-sync.service';

/**
 * Giá phân loại đi cùng mọi lượt đồng bộ sản phẩm: the real staging → preview → commit → publish
 * pipeline with the real ProductsService, over an in-memory replica set (commit uses a transaction).
 */
jest.setTimeout(120_000);

const ADMIN_ID = new Types.ObjectId().toString();
const ID = '101';

let rs: MongoMemoryReplSet;
let conn: Connection;
let ProductModel: Model<ProductDocument>;
let sync: ShopeeSyncService;
let products: ProductsService;
let sessionModel: Model<ShopeeSyncSessionDocument>;

function payload(prices: [cam: string, hong: string], modified: number): MarketplaceProductUploadDto {
  const variant = (id: string, tier: number, price: string) => ({
    externalVariantId: id, name: null, isDefault: false, sku: null, tierIndexes: [tier], imageId: null, imageUrl: null,
    normalPrice: price, promotionPrice: '0', effectivePrice: price,
    availableStock: 5, sellerStock: 5, shopeeStock: 0, reservedStock: 0, preOrder: false,
  });
  return {
    source: 'SHOPEE', externalProductId: ID, name: 'Đèn Loopy', rawStatus: 1, coverImageId: 'img', images: [
      { sourceImageId: 'img', sourceUrl: 'https://down-vn.img.susercontent.com/file/img', imageType: 'COVER', position: 0 },
    ],
    categoryIds: [], categoryNames: [], priceMin: prices[0], priceMax: prices[1], sellingPriceMin: prices[0], sellingPriceMax: prices[1],
    availableStock: 10, sellerStock: 10, shopeeStock: 0, soldCount: 0, viewCount: 0, likedCount: 0, dimension: {},
    tierVariations: [{ name: 'Màu', options: ['Cam', 'Hồng'] }], preOrder: false, sourceCreatedAt: 0, sourceModifiedAt: modified,
    variants: [variant('9001', 0, prices[0]), variant('9002', 1, prices[1])],
  } as unknown as MarketplaceProductUploadDto;
}

/** One full sync of the single-product shop; Detail is uploaded only when the diff asks for it. */
async function fullSync(prices: [string, string], modified: number) {
  const session = await sync.createOpenApiSession({ mode: ShopeeSyncMode.FULL, forceFullSync: false, ttlMinutes: 60 }, ADMIN_ID);
  const list = await sync.processListSnapshot(session, {
    total: 1, items: [{ externalProductId: ID, modifyTime: modified, createTime: 0, status: 1 }],
  });
  for (const id of list.detailProductIds) await sync.uploadProductDetail(session, id, { product: payload(prices, modified) });
  const id = session._id.toString();
  return { preview: await sync.preview(id), commit: await sync.commit(id, ADMIN_ID) };
}

const catalog = async () => (await ProductModel.findOne({}).lean())!;
const prices = (p: { variants: { color?: string; sellingPrice: number; finalPrice: number }[] }) =>
  Object.fromEntries(p.variants.map((v) => [v.color, [v.sellingPrice, v.finalPrice]]));

beforeAll(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' }, binary: { version: '5.0.19' } });
  conn = await mongoose.createConnection(rs.getUri('shopee-variant-price')).asPromise();
  sessionModel = conn.model(ShopeeSyncSession.name, ShopeeSyncSessionSchema) as unknown as Model<ShopeeSyncSessionDocument>;
  const itemModel = conn.model(ShopeeSyncItem.name, ShopeeSyncItemSchema) as unknown as Model<ShopeeSyncItemDocument>;
  const mpModel = conn.model(MarketplaceProduct.name, MarketplaceProductSchema) as unknown as Model<MarketplaceProductDocument>;
  const mvModel = conn.model(MarketplaceVariant.name, MarketplaceVariantSchema) as unknown as Model<MarketplaceVariantDocument>;
  const miModel = conn.model(MarketplaceProductImage.name, MarketplaceProductImageSchema) as unknown as Model<MarketplaceProductImageDocument>;
  const CategoryModel = conn.model(Category.name, CategorySchema) as unknown as Model<CategoryDocument>;
  ProductModel = conn.model(Product.name, ProductSchema) as unknown as Model<ProductDocument>;
  await Promise.all(Object.values(conn.models).map((m) => m.createCollection()));

  const audit = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
  const cache = { get: async () => undefined, set: async () => undefined, del: async () => undefined };
  const config = new ShopeeSyncConfigService({ get: (_k: string, d?: unknown) => d } as unknown as ConfigService);
  products = new ProductsService(ProductModel, CategoryModel, {} as never, cache as never, audit);
  const publish = new ShopeeCatalogPublishService(CategoryModel, products, config);
  sync = new ShopeeSyncService(sessionModel, itemModel, mpModel, mvModel, miModel, conn, config, audit, publish);
});

afterAll(async () => {
  await conn?.close();
  await rs?.stop();
});

beforeEach(async () => {
  for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  await Promise.all(Object.values(conn.models).map((m) => m.deleteMany({ isDeleted: { $in: [true, false, null] } })));
});

afterEach(() => jest.restoreAllMocks());

describe('đồng bộ sản phẩm Shopee kèm giá phân loại', () => {
  it('sản phẩm mới / thay đổi: giá từng phân loại ghi cùng lúc với sản phẩm', async () => {
    const first = await fullSync(['249000', '299000'], 1);
    expect(first.commit).toMatchObject({ publishedCount: 1, publishFailedCount: 0, variantPriceUpdatedCount: 0 });
    expect(prices(await catalog())).toEqual({ Cam: [249000, 249000], Hồng: [299000, 299000] });

    await fullSync(['259000', '319000'], 2);
    expect(prices(await catalog())).toEqual({ Cam: [259000, 259000], Hồng: [319000, 319000] });
  });

  it('sản phẩm "không đổi" thiếu giá phân loại: preview báo trước, commit ghi đúng giá và không đụng dữ liệu khác', async () => {
    await fullSync(['249000', '299000'], 1);
    // Như sản phẩm publish trước khi có giá phân loại; admin đã đổi tên + đặt giảm 10%.
    await ProductModel.updateOne({}, { $set: { variants: [], name: 'Tên admin đặt', discountPercent: 10 } });

    const { preview, commit } = await fullSync(['249000', '299000'], 1);
    expect(preview.unchangedProducts).toEqual([
      expect.objectContaining({
        externalProductId: ID,
        variantPriceChanges: [
          { label: 'Cam', oldPrice: null, newPrice: 249000 },
          { label: 'Hồng', oldPrice: null, newPrice: 299000 },
        ],
      }),
    ]);
    expect(commit).toMatchObject({ unchangedCount: 1, publishedCount: 0, variantPriceUpdatedCount: 1, publishErrors: [] });
    const p = await catalog();
    expect(prices(p)).toEqual({ Cam: [249000, 224100], Hồng: [299000, 269100] });
    expect(p.name).toBe('Tên admin đặt');
  });

  it('giá đã khớp thì không ghi lại; phân loại admin tự thêm được giữ nguyên', async () => {
    await fullSync(['249000', '299000'], 1);
    const before = await catalog();
    const same = await fullSync(['249000', '299000'], 1);
    expect(same.preview.unchangedProducts).toEqual([expect.objectContaining({ variantPriceChanges: [] })]);
    expect(same.commit.variantPriceUpdatedCount).toBe(0);
    expect((await catalog()).updatedAt).toEqual(before.updatedAt);

    await products.update(
      before._id.toString(),
      {
        colors: [{ name: 'Cam' }, { name: 'Hồng' }, { name: 'Tím' }],
        variants: [{ color: 'Cam', sellingPrice: 1000, sku: 'WEB-CAM' }, { color: 'Hồng', sellingPrice: 299000 }, { color: 'Tím', sellingPrice: 500000 }],
      },
      ADMIN_ID,
    );
    const { preview } = await fullSync(['249000', '299000'], 1);
    expect(preview.unchangedProducts[0]).toMatchObject({ variantPriceChanges: [{ label: 'Cam', oldPrice: 1000, newPrice: 249000 }] });
    const after = await catalog();
    expect(prices(after)).toEqual({ Cam: [249000, 249000], Hồng: [299000, 299000], Tím: [500000, 500000] });
    expect(after.variants.find((v) => v.color === 'Cam')!.sku).toBe('WEB-CAM');
  });

  it('sản phẩm đã xoá khỏi web không bị tạo lại; một sản phẩm ghi lỗi được báo trong publishErrors', async () => {
    await fullSync(['249000', '299000'], 1);
    await ProductModel.updateOne({}, { $set: { variants: [] } });
    jest.spyOn(products, 'update').mockRejectedValueOnce(new Error('boom'));
    const failed = await fullSync(['249000', '299000'], 1);
    expect(failed.commit).toMatchObject({
      status: 'COMMITTED', variantPriceUpdatedCount: 0, publishFailedCount: 1,
      publishErrors: [{ externalProductId: ID, error: 'Giá phân loại: boom' }],
    });

    await ProductModel.updateOne({}, { $set: { isDeleted: true } });
    const deleted = await fullSync(['249000', '299000'], 1);
    expect(deleted.commit).toMatchObject({ variantPriceUpdatedCount: 0, publishFailedCount: 0 });
    expect(await ProductModel.countDocuments({})).toBe(1);
  });

  it('nút "Cập nhật giá phân loại" vẫn dùng được, chỉ ghi sản phẩm lệch giá', async () => {
    await fullSync(['249000', '299000'], 1);
    expect(await sync.backfillVariantPrices(ADMIN_ID)).toEqual({ candidates: 1, updated: 0, skipped: 1, failed: [] });
    await ProductModel.updateOne({}, { $set: { variants: [] } });
    expect(await sync.backfillVariantPrices(ADMIN_ID)).toEqual({ candidates: 1, updated: 1, skipped: 0, failed: [] });
    expect(prices(await catalog())).toEqual({ Cam: [249000, 249000], Hồng: [299000, 299000] });
  });
});
