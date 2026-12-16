import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import slugify from 'slugify';
import { ProductsService } from '../products/products.service';
import {
  CreateProductDto,
  ProductColorDto,
  ProductSocialDto,
  ProductVariantPriceDto,
  UpdateProductDto,
} from '../products/dto/product.dto';
import { SocialPlatform } from '../products/schemas/product.schema';
import { Category, CategoryDocument } from '../categories/schemas/category.schema';
import { findVariantPrice, sanitizeVariantPrices } from '../products/product-variant-price.util';
import { MarketplaceProduct, MarketplaceProductDocument } from './schemas/marketplace-product.schema';
import { MarketplaceVariant, MarketplaceVariantDocument } from './schemas/marketplace-variant.schema';
import { MarketplaceImageType, MarketplaceProductImageDocument } from './schemas/marketplace-product-image.schema';
import { ShopeeSyncConfigService } from './shopee-sync.config';

const UNCATEGORIZED_SLUG = 'chua-phan-loai';
const UNCATEGORIZED_NAME = 'Chưa phân loại';

export interface PublishResult {
  externalProductId: string;
  action: 'created' | 'updated' | 'skipped';
  internalProductId?: string;
  error?: string;
}

export interface VariantPriceChange {
  /** "Đỏ / 20cm" */
  label: string;
  /** null = the combination had no price of its own (sold at the product price). */
  oldPrice: number | null;
  newPrice: number;
}

export interface VariantPricePlan {
  externalProductId: string;
  internalProductId: string;
  variants: ProductVariantPriceDto[];
  changes: VariantPriceChange[];
}

/** One mirror product with its variants — hydrated documents or lean rows. */
export interface VariantPriceSource {
  marketplaceProduct: Pick<MarketplaceProduct, 'externalProductId' | 'internalProductId' | 'tierVariations'>;
  variants: Pick<MarketplaceVariant, 'tierIndexes' | 'effectivePrice' | 'sku' | 'isDefault' | 'isActive'>[];
}

/** Pure mapping: Shopee's tier dimensions → Luxe Glow's simple colors/sizes.
 * Tier 1 → colors (name + one representative image per option, via any variant
 * whose tierIndexes[0] matches); tier 2 (if present) → sizes (plain names, Product
 * has no per-size price/stock). Never maps by option NAME — always by index,
 * matching how Shopee itself relates variants to tier options. */
export function buildColorsAndSizes(
  tierVariations: { name: string; options: string[] }[],
  variants: { tierIndexes: number[]; imageUrl: string | null }[],
): { colors: ProductColorDto[]; sizes: string[] } {
  const colorTier = tierVariations[0];
  const sizeTier = tierVariations[1];

  const colors: ProductColorDto[] = colorTier
    ? colorTier.options.map((name, optionIndex) => {
        const match = variants.find((v) => v.tierIndexes[0] === optionIndex && v.imageUrl);
        return { name, images: match?.imageUrl ? [match.imageUrl] : [] };
      })
    : [];

  const sizes = sizeTier ? sizeTier.options.filter((s) => s.trim().length > 0) : [];

  return { colors, sizes };
}

/** Pure mapping: each Shopee model's own price → `Product.variants` (giá theo phân loại).
 * Same index-based tier mapping as buildColorsAndSizes (tier 1 → color, tier 2 → size), so
 * the color/size names line up exactly with what the storefront offers. The price is the
 * model's effective price (promotion price when one runs) — the same basis the product-level
 * `sellingPrice` (= sellingPriceMin) uses. A no-variation product returns [] (its single
 * price is the product price). */
export function buildVariantPrices(
  tierVariations: { name: string; options: string[] }[],
  variants: { tierIndexes: number[]; effectivePrice: string; sku?: string | null; isDefault?: boolean }[],
): ProductVariantPriceDto[] {
  if (tierVariations.length === 0) return [];
  const out: ProductVariantPriceDto[] = [];
  for (const v of variants) {
    if (v.isDefault) continue;
    const price = Number(v.effectivePrice);
    if (!Number.isFinite(price) || price <= 0) continue;
    const color = tierVariations[0]?.options[v.tierIndexes[0]]?.trim();
    const size = tierVariations[1] ? tierVariations[1].options[v.tierIndexes[1]]?.trim() : undefined;
    if (!color && !size) continue;
    out.push({
      ...(color ? { color } : {}),
      ...(size ? { size } : {}),
      sellingPrice: Math.round(price),
      ...(v.sku ? { sku: v.sku } : {}),
    });
  }
  return out;
}

/** Puts Shopee's variant prices onto a catalog product's current `variants`. Only options the
 * catalog offers are touched; entries Shopee doesn't know (an option the admin added or renamed)
 * are kept. `changes` is empty when every price already matches. */
export function mergeVariantPrices(
  product: { colors?: { name: string }[]; sizes?: string[]; variants?: ProductVariantPriceDto[] },
  shopeePrices: ProductVariantPriceDto[],
): { variants: ProductVariantPriceDto[]; changes: VariantPriceChange[] } {
  const current = product.variants ?? [];
  const incoming = sanitizeVariantPrices(shopeePrices, (product.colors ?? []).map((c) => c.name), product.sizes ?? []);
  const changes: VariantPriceChange[] = [];
  for (const v of incoming) {
    const existing = findVariantPrice(current, v.color, v.size);
    if (!v.sku && existing?.sku) v.sku = existing.sku;
    const oldPrice = existing?.sellingPrice ?? null;
    if (oldPrice !== v.sellingPrice) {
      changes.push({ label: [v.color, v.size].filter(Boolean).join(' / '), oldPrice, newPrice: v.sellingPrice });
    }
  }
  const toDto = ({ color, size, sellingPrice, sku }: ProductVariantPriceDto): ProductVariantPriceDto => ({ color, size, sellingPrice, sku });
  return {
    variants: [...incoming.map(toDto), ...current.filter((v) => !findVariantPrice(incoming, v.color, v.size)).map(toDto)],
    changes,
  };
}

/** Builds the Shopee entry for `Product.socials` — real Shopee URL format confirmed
 * by the shop owner: `https://shopee.vn/{product_slug}-i.{shop_id}.{product_id}`.
 * `shopId` here is Shopee's own PUBLIC numeric shop id (`ShopeeSyncConfigSnapshot.
 * publicShopId`) — deliberately NOT the internal sync-partition `shopId`, so the link
 * stays correct regardless of that value. The slug text itself is cosmetic only
 * (Shopee resolves the product from the `-i.{shop_id}.{product_id}` suffix alone), so
 * any reasonable ASCII slug works — falls back to `san-pham` if the name has no
 * sluggable characters at all. */
export function buildShopeeSocialLink(shopId: string, externalProductId: string, productName: string, template: string): string {
  const productSlug = slugify(sanitizeProductName(productName), { lower: true, strict: true }) || 'san-pham';
  return template
    .replace('{product_slug}', productSlug)
    .replace('{shop_id}', encodeURIComponent(shopId))
    .replace('{product_id}', encodeURIComponent(externalProductId));
}

/** Some Shopee sellers decorate a product name with stylized Unicode font variants
 * (Mathematical Alphanumeric Symbols, e.g. `𝒞𝒽𝑒𝓇𝓇𝓎`) and emoji/icons for marketing
 * flair. `NFKC` normalization resolves those font-variant characters back to plain
 * Latin letters while leaving real Vietnamese diacritics (e.g. `Đèn`) untouched —
 * those are already in canonical composed form, so NFKC is a no-op on them. The
 * regex then strips decorative pictographs/emoji that have no plain-text form.
 * Without this, a name made up entirely of such characters leaves `slugify(name,
 * { strict: true })` with nothing to work with, producing an empty string that
 * fails `Product.slug`'s `required` validator (Mongoose treats `''` as missing
 * for String fields). Falls back to the untouched, trimmed name in the (unlikely)
 * case sanitizing would empty it out entirely, so `Product.name` is never blanked. */
const DECORATIVE_SYMBOL_REGEX =
  /[\u{1F1E6}-\u{1F1FF}\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{2190}-\u{21FF}\u{FE0F}\u{200D}]/gu;

export function sanitizeProductName(rawName: string): string {
  const plain = rawName
    .normalize('NFKC')
    .replace(DECORATIVE_SYMBOL_REGEX, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain || rawName.trim();
}

/** Replaces any existing SHOPEE entry with the fresh one, leaving every other
 * platform (Facebook, TikTok, manually-added...) untouched — `ProductsService`
 * itself has no merge semantics, `socials` is a full-array replace on update. */
export function mergeShopeeSocial(existingSocials: ProductSocialDto[], shopeeSocial: ProductSocialDto): ProductSocialDto[] {
  return [...existingSocials.filter((s) => s.name !== SocialPlatform.SHOPEE), shopeeSocial];
}

@Injectable()
export class ShopeeCatalogPublishService {
  private readonly logger = new Logger(ShopeeCatalogPublishService.name);
  private uncategorizedIdCache: Types.ObjectId | null = null;

  constructor(
    @InjectModel(Category.name) private readonly categoryModel: Model<CategoryDocument>,
    private readonly productsService: ProductsService,
    private readonly configService: ShopeeSyncConfigService,
  ) {}

  private async getOrCreateUncategorizedCategoryId(): Promise<Types.ObjectId> {
    if (this.uncategorizedIdCache) return this.uncategorizedIdCache;
    const category = await this.categoryModel
      .findOneAndUpdate(
        { slug: UNCATEGORIZED_SLUG },
        { $setOnInsert: { name: UNCATEGORIZED_NAME, slug: UNCATEGORIZED_SLUG, isActive: true } },
        { upsert: true, new: true },
      )
      .exec();
    this.uncategorizedIdCache = category._id as Types.ObjectId;
    return this.uncategorizedIdCache;
  }

  /**
   * Creates (first sync) or updates (later syncs) the real catalog `Product` for
   * one synced Shopee product, reusing `ProductsService` so pricing/slug/audit-log
   * rules stay identical to a manually-created product. Never touches
   * category/costPrice on update — those become Admin-owned decisions once the
   * product exists (see docs/shopee-sync-flow.md "Đồng bộ vào catalog thật").
   *
   * `isActive`: forced to `false` whenever `sellingPrice <= 0` (broken/incomplete
   * price data must never go live for sale); never force-reactivates a product an
   * Admin deliberately deactivated for other reasons once price data is healthy.
   */
  async publishProduct(
    marketplaceProduct: MarketplaceProductDocument,
    variants: MarketplaceVariantDocument[],
    images: MarketplaceProductImageDocument[],
    staffId: string,
  ): Promise<PublishResult> {
    const externalProductId = marketplaceProduct.externalProductId;
    try {
      const cfg = this.configService.get();
      const productName = sanitizeProductName(marketplaceProduct.name);
      const activeVariants = variants.filter((v) => v.isActive);
      const { colors, sizes } = buildColorsAndSizes(
        marketplaceProduct.tierVariations,
        activeVariants.map((v) => ({ tierIndexes: v.tierIndexes, imageUrl: v.imageUrl })),
      );
      const variantPrices = buildVariantPrices(marketplaceProduct.tierVariations, activeVariants);
      const galleryImages = images
        .filter((img) => img.isActive && img.imageType !== MarketplaceImageType.VARIANT)
        .sort((a, b) => a.position - b.position)
        .map((img) => img.sourceUrl);
      const sellingPrice = Number(marketplaceProduct.sellingPriceMin) || 0;
      const stock = marketplaceProduct.availableStock;
      const isActive = sellingPrice > 0;
      const shopeeSocial: ProductSocialDto = {
        name: SocialPlatform.SHOPEE,
        id: externalProductId,
        link: buildShopeeSocialLink(cfg.publicShopId, externalProductId, productName, cfg.productUrlTemplate),
      };

      if (!marketplaceProduct.internalProductId) {
        const categoryId = await this.getOrCreateUncategorizedCategoryId();
        const dto: CreateProductDto = {
          name: productName,
          category: categoryId.toString(),
          images: galleryImages,
          video: marketplaceProduct.videoUrl ?? undefined,
          colors,
          sizes,
          variants: variantPrices,
          socials: [shopeeSocial],
          costPrice: 0,
          sellingPrice,
          discountPercent: 0,
          stock,
          description: marketplaceProduct.description ?? undefined,
          isActive,
        };
        const created = await this.productsService.create(dto, staffId);
        marketplaceProduct.internalProductId = created._id as Types.ObjectId;
        await marketplaceProduct.save();
        return { externalProductId, action: 'created', internalProductId: created._id.toString() };
      }

      const existing = await this.productsService.findById(marketplaceProduct.internalProductId.toString(), true).catch(() => null);
      if (!existing) {
        this.logger.warn(`internalProductId ${marketplaceProduct.internalProductId} không còn tồn tại cho ${externalProductId}, tạo lại.`);
        marketplaceProduct.internalProductId = null;
        return this.publishProduct(marketplaceProduct, variants, images, staffId);
      }

      const updateDto: UpdateProductDto = {
        name: productName,
        images: galleryImages,
        video: marketplaceProduct.videoUrl ?? undefined,
        colors,
        sizes,
        variants: variantPrices,
        socials: mergeShopeeSocial(existing.socials ?? [], shopeeSocial),
        sellingPrice,
        stock,
        description: marketplaceProduct.description ?? undefined,
      };
      if (!isActive) updateDto.isActive = false;

      const updated = await this.productsService.update(marketplaceProduct.internalProductId.toString(), updateDto, staffId);
      return { externalProductId, action: 'updated', internalProductId: updated._id.toString() };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Lỗi không xác định khi publish sản phẩm';
      this.logger.error(`Publish thất bại cho product ${externalProductId}: ${message}`);
      return { externalProductId, action: 'skipped', error: message };
    }
  }

  /**
   * Which catalog products carry variant prices that differ from the Shopee mirror. Used for
   * products a sync leaves alone (UNCHANGED → publishProduct() never runs) and for the backfill
   * button. Products without variation tiers, not linked, or deleted from the catalog are skipped.
   */
  async planVariantPriceUpdates(items: VariantPriceSource[]): Promise<VariantPricePlan[]> {
    const linked = items.filter((i) => i.marketplaceProduct.internalProductId);
    const catalog = await this.productsService.findManyByIds(linked.map((i) => i.marketplaceProduct.internalProductId!));
    const catalogById = new Map(catalog.map((p) => [p._id.toString(), p]));
    const plans: VariantPricePlan[] = [];
    for (const { marketplaceProduct, variants } of linked) {
      const product = catalogById.get(marketplaceProduct.internalProductId!.toString());
      if (!product) continue;
      const shopeePrices = buildVariantPrices(
        marketplaceProduct.tierVariations ?? [],
        variants.filter((v) => v.isActive),
      );
      const merged = mergeVariantPrices(product, shopeePrices);
      if (merged.changes.length === 0) continue;
      plans.push({
        externalProductId: marketplaceProduct.externalProductId,
        internalProductId: product._id.toString(),
        ...merged,
      });
    }
    return plans;
  }

  /** Writes ONLY `variants` for each plan — name, images, base price… stay untouched, so admin
   * edits survive. Best-effort: one failing product never blocks the others. */
  async applyVariantPrices(
    plans: VariantPricePlan[],
    staffId: string,
  ): Promise<{ updated: number; failed: { externalProductId: string; error: string }[] }> {
    let updated = 0;
    const failed: { externalProductId: string; error: string }[] = [];
    for (const { externalProductId, internalProductId, variants } of plans) {
      try {
        await this.productsService.update(internalProductId, { variants }, staffId);
        updated += 1;
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Lỗi không xác định';
        this.logger.error(`Cập nhật giá phân loại thất bại cho ${externalProductId}: ${message}`);
        failed.push({ externalProductId, error: message });
      }
    }
    return { updated, failed };
  }
}
