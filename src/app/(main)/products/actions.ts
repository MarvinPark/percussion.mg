"use server";

import { describeError, isNextControlFlowError } from "@/lib/error-detail";
import { getCurrentUserProfile, getModifierInfo, requirePermission } from "@/lib/profile";
import {
  fetchProductsListView,
  fetchSaleProductById,
  PRODUCT_PAGE_SIZE,
  searchProductsForDropdown,
  searchSaleProductsForDropdown,
} from "@/lib/product-list-loader";
import type { ProductListSort } from "@/lib/product-list-sort";
import { normalizeProductSearchQuery } from "@/lib/postgrest-search-filter";
import { createInlineProduct } from "@/lib/inline-product-create";
import {
  INSERTED_PRODUCT_SELECT,
  toInlineCreatedProduct,
  toSaleProductOption,
  type InlineCreatedProduct,
  type InlineProductCreateInput,
  type InsertedProductRecord,
} from "@/lib/inline-product-create-shared";
import {
  createDuplicateSkuContext,
  createRegistrationSkuContext,
  DUPLICATE_SKU_MESSAGE,
  findProductBySku,
  normalizeProductSku,
  resolveDuplicateSku,
  resolveRegistrationSku,
} from "@/lib/product-duplicate";
import {
  fetchProductReservationsByProductIds,
  type ProductReservationsByProductId,
} from "@/lib/product-reservations";
import { PRODUCT_LIST_SELECT } from "@/lib/product-list-select";
import {
  addLocationStock,
  deductLocationStock,
  inferPrimaryStockLocation,
  isStockLocation,
  normalizeStockLocation,
  sumLocationStock,
  type StockLocation,
  type StockLocationField,
  STOCK_LOCATION_FIELD,
} from "@/lib/stock-locations";
import { parseStockInText } from "@/lib/stock-in-text-parser";
import { fetchNonStockCategoryNames } from "@/lib/non-stock-category-options";
import { isNonStockServiceItem } from "@/lib/quote-fulfillment";
import { findProductForStockInTextLookup } from "@/lib/stock-in-text-product-lookup";
import {
  EMPTY_PRODUCT_REGISTER_FIELD_SUGGESTIONS,
  fetchProductListFilterOptions,
  type ProductRegisterFieldSuggestions,
} from "@/lib/product-list-scope-filters";
import { createClient } from "@/lib/supabase/server";
import { SALE_PRODUCT_OPTION_SELECT, type SaleProductOption } from "@/types/sale";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

async function recordStockMovement(
  supabase: Awaited<ReturnType<typeof createClient>>,
  payload: {
    product_id: string;
    movement_type: "in" | "out" | "adjust";
    quantity: number;
    stock_before: number;
    stock_after: number;
    note: string | null;
    movement_date?: string | null;
  },
) {
  const modifier = await getModifierInfo();

  if ("error" in modifier) {
    return modifier;
  }

  const { error } = await supabase.from("stock_movements").insert({
    product_id: payload.product_id,
    movement_type: payload.movement_type,
    quantity: payload.quantity,
    stock_before: payload.stock_before,
    stock_after: payload.stock_after,
    note: payload.note,
    movement_date: payload.movement_date ?? null,
    modified_by_user_id: modifier.userId,
    modified_by_name: modifier.name,
  });

  if (error) {
    if (error.message.includes("movement_date")) {
      return {
        error:
          "입고일 저장에 실패했습니다. Supabase SQL Editor에서 supabase/schema-stock-movement-date.sql을 실행해 주세요.",
      };
    }
    return { error: "재고 변동 기록 저장에 실패했습니다." };
  }

  return { ok: true as const };
}

function parseProductForm(formData: FormData) {
  const stock_location = String(formData.get("stock_location") ?? "양재").trim();
  const stock_quantity = Number(formData.get("stock_quantity") ?? 0);

  const locationStocks = {
    stock_yangjae: 0,
    stock_uiwang: 0,
  };

  const hasLocationFields = formData.has("stock_yangjae");

  if (hasLocationFields) {
    locationStocks.stock_yangjae = Number(formData.get("stock_yangjae") ?? 0);
    locationStocks.stock_uiwang = Number(formData.get("stock_uiwang") ?? 0);
  } else if (isStockLocation(normalizeStockLocation(stock_location))) {
    const field =
      STOCK_LOCATION_FIELD[normalizeStockLocation(stock_location)];
    locationStocks[field as keyof typeof locationStocks] = stock_quantity;
  } else {
    locationStocks.stock_yangjae = stock_quantity;
  }

  const resolvedStockLocation = hasLocationFields
    ? inferPrimaryStockLocation(locationStocks)
    : normalizeStockLocation(stock_location);

  return {
    sku: String(formData.get("sku") ?? "").trim(),
    product_name: String(formData.get("product_name") ?? "").trim(),
    model_name: String(formData.get("model_name") ?? "").trim(),
    brand: String(formData.get("brand") ?? "").trim(),
    category: String(formData.get("category") ?? "").trim(),
    supplier: String(formData.get("supplier") ?? "").trim(),
    color: String(formData.get("color") ?? "").trim(),
    product_option: String(formData.get("product_option") ?? "").trim(),
    size: String(formData.get("size") ?? "").trim(),
    purchase_price: Number(formData.get("purchase_price") ?? 0),
    sale_price: Number(formData.get("sale_price") ?? 0),
    stock_quantity,
    min_stock_quantity: Number(formData.get("min_stock_quantity") ?? 0),
    keywords: String(formData.get("keywords") ?? "").trim(),
    is_key_stock: formData.get("is_key_stock") === "on",
    stock_location: resolvedStockLocation,
    ...locationStocks,
  };
}

function validateProduct(data: ReturnType<typeof parseProductForm>) {
  if (!data.sku) return "SKU(모델번호)를 입력해 주세요.";
  if (!data.product_name) return "제품명을 입력해 주세요.";
  if (!data.model_name) return "모델명을 입력해 주세요.";
  if (!data.supplier) return "공급처를 입력해 주세요.";
  if (data.purchase_price < 0 || data.sale_price < 0) {
    return "가격은 0 이상이어야 합니다.";
  }
  if (data.min_stock_quantity < 0) {
    return "최소 재고 알림 수량은 0 이상이어야 합니다.";
  }
  return null;
}

function productPayload(data: ReturnType<typeof parseProductForm>) {
  const total = sumLocationStock(data);

  return {
    sku: data.sku,
    product_name: data.product_name,
    model_name: data.model_name,
    brand: data.brand || null,
    category: data.category || null,
    supplier: data.supplier,
    color: data.color || null,
    product_option: data.product_option || null,
    size: data.size || null,
    purchase_price: data.purchase_price,
    sale_price: data.sale_price,
    stock_quantity: total,
    min_stock_quantity: data.min_stock_quantity,
    keywords: data.keywords || null,
    is_key_stock: data.is_key_stock,
    stock_location: data.stock_location,
    stock_yangjae: data.stock_yangjae,
    stock_uiwang: data.stock_uiwang,
  };
}

async function ensureManageProducts(
  supabase: Awaited<ReturnType<typeof createClient>>,
) {
  const auth = await requirePermission("manageProducts");
  if ("error" in auth) return auth;
  return null;
}

async function insertProductFromForm(
  formData: FormData,
): Promise<{ error?: string; productId?: string; product?: InlineCreatedProduct }> {
  const data = parseProductForm(formData);
  const error = validateProduct(data);
  if (error) return { error };

  const supabase = await createClient();
  const denied = await ensureManageProducts(supabase);
  if (denied) return denied;

  const registrationContext = await createRegistrationSkuContext(supabase, [
    data.sku,
  ]);
  const resolved = resolveRegistrationSku(
    { sku: data.sku, purchase_price: data.purchase_price },
    registrationContext,
  );
  if ("error" in resolved) {
    return { error: resolved.error };
  }

  const { data: inserted, error: dbError } = await supabase
    .from("products")
    .insert({ ...productPayload(data), sku: resolved.sku })
    .select(INSERTED_PRODUCT_SELECT)
    .single();

  if (dbError) {
    if (dbError.code === "23505") {
      return {
        error: DUPLICATE_SKU_MESSAGE,
      };
    }
    return { error: "제품 등록에 실패했습니다. 잠시 후 다시 시도해 주세요." };
  }

  revalidatePath("/products");
  revalidatePath("/products/key-stock");
  revalidatePath("/dashboard");

  const product = inserted
    ? toInlineCreatedProduct(inserted as InsertedProductRecord)
    : undefined;

  return {
    productId: product?.id,
    product,
  };
}

export async function createProduct(formData: FormData) {
  const result = await insertProductFromForm(formData);
  if (result.error) return { error: result.error };

  redirect("/products");
}

export async function createProductInlineList(formData: FormData) {
  return insertProductFromForm(formData);
}

export async function loadProductRegisterFieldSuggestions(): Promise<ProductRegisterFieldSuggestions> {
  try {
    const supabase = await createClient();
    const { suggestions } = await fetchProductListFilterOptions(supabase);
    return suggestions;
  } catch {
    return EMPTY_PRODUCT_REGISTER_FIELD_SUGGESTIONS;
  }
}

export async function createProductFromFormAction(
  formData: FormData,
): Promise<{ error: string } | { product: InlineCreatedProduct }> {
  const result = await insertProductFromForm(formData);

  if (result.error) {
    return { error: result.error };
  }

  if (!result.product) {
    return { error: "제품 등록에 실패했습니다. 잠시 후 다시 시도해 주세요." };
  }

  return { product: result.product };
}

export async function createInlineProductAction(
  input: InlineProductCreateInput,
): Promise<{ error: string } | { product: InlineCreatedProduct }> {
  const result = await createInlineProduct(input);

  if ("product" in result) {
    revalidatePath("/products");
    revalidatePath("/products/key-stock");
    revalidatePath("/dashboard");
  }

  return result;
}

export async function updateProduct(formData: FormData) {
  const id = String(formData.get("id") ?? "");
  if (!id) return { error: "수정할 제품을 찾을 수 없습니다." };

  const data = parseProductForm(formData);
  const error = validateProduct(data);
  if (error) return { error };

  const supabase = await createClient();
  const denied = await ensureManageProducts(supabase);
  if (denied) return denied;

  const duplicate = await findProductBySku(supabase, data.sku, id);
  if (duplicate) {
    return { error: DUPLICATE_SKU_MESSAGE };
  }

  const { error: dbError } = await supabase
    .from("products")
    .update({ ...productPayload(data), updated_at: new Date().toISOString() })
    .eq("id", id);

  if (dbError) {
    if (dbError.code === "23505") {
      return {
        error: DUPLICATE_SKU_MESSAGE,
      };
    }
    return { error: "제품 수정에 실패했습니다. 잠시 후 다시 시도해 주세요." };
  }

  revalidatePath("/products");
  revalidatePath(`/products/${id}/edit`);
  revalidatePath("/products/key-stock");
  redirect("/products");
}

export type ProductInlineField =
  | "supplier"
  | "category"
  | "brand"
  | "product_name"
  | "model_name"
  | "sku"
  | "stock_yangjae"
  | "stock_uiwang"
  | "reserved_quantity"
  | "stock_quantity"
  | "sale_price"
  | "purchase_price";

export type UpdateProductFieldOptions = {
  recordAsInbound?: boolean;
};

export async function updateProductField(
  productId: string,
  field: ProductInlineField,
  rawValue: string,
  options?: UpdateProductFieldOptions,
): Promise<{ error?: string }> {
  try {
    return await updateProductFieldInternal(productId, field, rawValue, options);
  } catch (error) {
    if (isNextControlFlowError(error)) throw error;

    console.error("[updateProductField] 예상하지 못한 오류", {
      productId,
      field,
      error,
    });

    return { error: `수정 중 오류가 발생했습니다. ${describeError(error)}` };
  }
}

async function updateProductFieldInternal(
  productId: string,
  field: ProductInlineField,
  rawValue: string,
  options?: UpdateProductFieldOptions,
): Promise<{ error?: string }> {
  if (!productId) {
    return { error: "수정할 제품을 찾을 수 없습니다." };
  }

  const supabase = await createClient();
  const denied = await ensureManageProducts(supabase);
  if (denied) return denied;

  const { data: product } = await supabase
    .from("products")
    .select("*")
    .eq("id", productId)
    .single();

  if (!product) {
    return { error: "제품을 찾을 수 없습니다." };
  }

  const updateData: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
  };

  switch (field) {
    case "supplier": {
      const supplier = rawValue.trim();
      if (!supplier) return { error: "공급처를 입력해 주세요." };
      updateData.supplier = supplier;
      break;
    }
    case "category":
      updateData.category = rawValue.trim() || null;
      break;
    case "brand":
      updateData.brand = rawValue.trim() || null;
      break;
    case "product_name": {
      const product_name = rawValue.trim();
      if (!product_name) return { error: "제품명을 입력해 주세요." };
      updateData.product_name = product_name;
      break;
    }
    case "model_name": {
      const model_name = rawValue.trim();
      if (!model_name) return { error: "모델명을 입력해 주세요." };
      updateData.model_name = model_name;
      break;
    }
    case "sku": {
      const sku = rawValue.trim();
      if (!sku) return { error: "SKU(모델번호)를 입력해 주세요." };
      if (sku !== product.sku) {
        const duplicate = await findProductBySku(supabase, sku, productId);
        if (duplicate) return { error: DUPLICATE_SKU_MESSAGE };
      }
      updateData.sku = sku;
      break;
    }
    case "stock_yangjae":
    case "stock_uiwang": {
      const locationValue = Number(rawValue);
      if (Number.isNaN(locationValue)) {
        return { error: "재고는 숫자여야 합니다." };
      }

      const locationLabel = field === "stock_yangjae" ? "양재" : "의왕";
      const previousLocationValue = Number(product[field]) || 0;
      const locationDelta = locationValue - previousLocationValue;

      updateData[field] = locationValue;
      const yangjae =
        field === "stock_yangjae"
          ? locationValue
          : Number(product.stock_yangjae) || 0;
      const uiwang =
        field === "stock_uiwang"
          ? locationValue
          : Number(product.stock_uiwang) || 0;
      updateData.stock_quantity = yangjae + uiwang;

      const stockBefore = Number(product.stock_quantity) || 0;
      const stockAfter = updateData.stock_quantity as number;

      if (locationDelta > 0) {
        if (options?.recordAsInbound) {
          const movementResult = await recordStockMovement(supabase, {
            product_id: productId,
            movement_type: "in",
            quantity: locationDelta,
            stock_before: stockBefore,
            stock_after: stockAfter,
            note: `목록에서 ${locationLabel} 입고`,
          });

          if ("error" in movementResult) {
            return { error: movementResult.error };
          }
        }
      } else if (locationDelta < 0) {
        const movementResult = await recordStockMovement(supabase, {
          product_id: productId,
          movement_type: "adjust",
          quantity: Math.abs(locationDelta),
          stock_before: stockBefore,
          stock_after: stockAfter,
          note: `목록에서 ${locationLabel} 수정`,
        });

        if ("error" in movementResult) {
          return { error: movementResult.error };
        }
      }
      break;
    }
    case "reserved_quantity":
      return {
        error: "예약 수량은 견적 목록의 예약 버튼으로만 관리합니다.",
      };
    case "stock_quantity": {
      const stock_quantity = Number(rawValue);
      if (Number.isNaN(stock_quantity)) {
        return { error: "재고는 숫자여야 합니다." };
      }

      const stockBefore = product.stock_quantity;
      if (stockBefore === stock_quantity) break;

      const delta = stock_quantity - stockBefore;
      const locationField =
        STOCK_LOCATION_FIELD[normalizeStockLocation(product.stock_location)];

      const currentLocationStock = product[locationField as StockLocationField] as number;
      const nextLocationStock = currentLocationStock + delta;

      updateData[locationField] = nextLocationStock;
      updateData.stock_quantity = stock_quantity;

      const movementResult = await recordStockMovement(supabase, {
        product_id: productId,
        movement_type: "adjust",
        quantity: Math.abs(delta),
        stock_before: stockBefore,
        stock_after: stock_quantity,
        note: "목록에서 합계 재고 수정",
      });

      if ("error" in movementResult) {
        return { error: movementResult.error };
      }
      break;
    }
    case "sale_price":
    case "purchase_price": {
      const price = Number(rawValue.replace(/,/g, ""));
      if (Number.isNaN(price) || price < 0) {
        return { error: "가격은 0 이상 숫자여야 합니다." };
      }
      updateData[field] = price;
      break;
    }
    default:
      return { error: "수정할 수 없는 항목입니다." };
  }

  const { error: dbError } = await supabase
    .from("products")
    .update(updateData)
    .eq("id", productId);

  if (dbError) {
    if (dbError.code === "23505") {
      return {
        error: DUPLICATE_SKU_MESSAGE,
      };
    }
    return { error: "수정에 실패했습니다. 잠시 후 다시 시도해 주세요." };
  }

  try {
    revalidatePath("/products");
    revalidatePath("/products/stock/list");
    revalidatePath("/products/history");
    revalidatePath("/products/key-stock");
    revalidatePath("/dashboard");
  } catch (error) {
    console.error("[updateProductField] revalidatePath 실패", {
      productId,
      field,
      error,
    });
  }

  return {};
}

export async function updateStock(formData: FormData) {
  const id = String(formData.get("id") ?? "");
  const stock_quantity = Number(formData.get("stock_quantity") ?? 0);

  if (!id) return;
  if (Number.isNaN(stock_quantity)) return;

  const supabase = await createClient();
  const denied = await ensureManageProducts(supabase);
  if (denied) return;

  const { data: product } = await supabase
    .from("products")
    .select(
      "stock_quantity, stock_location, stock_yangjae, stock_uiwang",
    )
    .eq("id", id)
    .single();

  if (!product) return;

  const stockBefore = product.stock_quantity;
  if (stockBefore === stock_quantity) return;

  const delta = stock_quantity - stockBefore;
  const locationField =
    STOCK_LOCATION_FIELD[normalizeStockLocation(product.stock_location)];
  const currentLocationStock = product[locationField as StockLocationField] as number;
  const nextLocationStock = currentLocationStock + delta;

  const movementResult = await recordStockMovement(supabase, {
    product_id: id,
    movement_type: "adjust",
    quantity: Math.abs(delta),
    stock_before: stockBefore,
    stock_after: stock_quantity,
    note: "대시보드에서 직접 수정",
  });

  if ("error" in movementResult) return;

  await supabase
    .from("products")
    .update({
      [locationField]: nextLocationStock,
      stock_quantity,
      updated_at: new Date().toISOString(),
    })
    .eq("id", id);

  revalidatePath("/products");
  revalidatePath("/products/stock/list");
  revalidatePath("/products/history");
  revalidatePath("/products/key-stock");
  revalidatePath("/dashboard");
}

export async function registerStockMovement(formData: FormData) {
  const product_id = String(formData.get("product_id") ?? "");
  const movement_type = String(formData.get("movement_type") ?? "") as
    | "in"
    | "out";
  const quantity = Number(formData.get("quantity") ?? 0);
  const note = String(formData.get("note") ?? "").trim();

  if (!product_id) return { error: "제품을 선택해 주세요." };
  if (movement_type !== "in" && movement_type !== "out") {
    return { error: "입고 또는 출고를 선택해 주세요." };
  }
  if (!quantity || quantity <= 0 || Number.isNaN(quantity)) {
    return { error: "수량은 1 이상 입력해 주세요." };
  }

  const supabase = await createClient();
  const denied = await ensureManageProducts(supabase);
  if (denied) return denied;

  const { data: product } = await supabase
    .from("products")
    .select(
      "stock_quantity, stock_location, stock_yangjae, stock_uiwang",
    )
    .eq("id", product_id)
    .single();

  if (!product) return { error: "제품을 찾을 수 없습니다." };

  const stockBefore = product.stock_quantity;
  let locationPatch: Pick<typeof product, "stock_yangjae" | "stock_uiwang">;

  if (movement_type === "in") {
    locationPatch = addLocationStock(product, quantity);
  } else {
    const deducted = deductLocationStock(product, quantity, false);
    if (!deducted) {
      return {
        error: `재고가 부족합니다. (현재 ${stockBefore}개, 출고 ${quantity}개)`,
      };
    }
    locationPatch = deducted.next;
  }

  const stockAfter = sumLocationStock({ ...product, ...locationPatch });

  const movementResult = await recordStockMovement(supabase, {
    product_id,
    movement_type,
    quantity,
    stock_before: stockBefore,
    stock_after: stockAfter,
    note: note || null,
  });

  if ("error" in movementResult) {
    return { error: movementResult.error };
  }

  await supabase
    .from("products")
    .update({
      ...locationPatch,
      stock_quantity: stockAfter,
      updated_at: new Date().toISOString(),
    })
    .eq("id", product_id);

  revalidatePath("/products");
  revalidatePath("/products/stock");
  revalidatePath("/products/stock/list");
  revalidatePath("/products/history");
  revalidatePath("/products/key-stock");
  revalidatePath("/dashboard");

  redirect("/products/history");
}

type StockInLineInput = {
  movement_date: string;
  product_id: string;
  quantity: number;
};

function parseStockInLinesJson(raw: string): {
  lines?: StockInLineInput[];
  error?: string;
} {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return { error: "입고할 제품을 한 줄 이상 추가해 주세요." };
    }

    const lines: StockInLineInput[] = [];

    for (let index = 0; index < parsed.length; index += 1) {
      const row = parsed[index] as Record<string, unknown>;
      const lineNumber = index + 1;
      const product_id = String(row.product_id ?? "");
      const movement_date = String(row.movement_date ?? "").trim();
      const quantity = Number(row.quantity ?? 0);

      if (!movement_date) {
        return { error: `${lineNumber}번째 줄: 입고일을 입력해 주세요.` };
      }

      if (!product_id) {
        return { error: `${lineNumber}번째 줄: 제품을 선택해 주세요.` };
      }

      if (!quantity || quantity <= 0 || Number.isNaN(quantity)) {
        return { error: `${lineNumber}번째 줄: 수량은 1 이상 입력해 주세요.` };
      }

      lines.push({
        movement_date,
        product_id,
        quantity: Math.round(quantity),
      });
    }

    return { lines };
  } catch {
    return { error: "입고 데이터 형식이 올바르지 않습니다." };
  }
}

type StockInProductRow = {
  id: string;
  product_name: string;
  sku: string;
  stock_quantity: number;
  stock_location: string | null;
  stock_yangjae: number;
  stock_uiwang: number;
};

async function applyStockInForProduct(
  supabase: Awaited<ReturnType<typeof createClient>>,
  product: Pick<
    StockInProductRow,
    | "id"
    | "product_name"
    | "stock_quantity"
    | "stock_location"
    | "stock_yangjae"
    | "stock_uiwang"
  >,
  quantity: number,
  movement_date: string,
  label: string,
): Promise<{ error?: string }> {
  const stockBefore = product.stock_quantity;
  const locationPatch = addLocationStock(product, quantity);
  const stockAfter = sumLocationStock({ ...product, ...locationPatch });

  const movementResult = await recordStockMovement(supabase, {
    product_id: product.id,
    movement_type: "in",
    quantity,
    stock_before: stockBefore,
    stock_after: stockAfter,
    note: null,
    movement_date,
  });

  if ("error" in movementResult) {
    return {
      error: `${label} (${product.product_name}): ${movementResult.error}`,
    };
  }

  const { error: updateError } = await supabase
    .from("products")
    .update({
      ...locationPatch,
      stock_quantity: stockAfter,
      updated_at: new Date().toISOString(),
    })
    .eq("id", product.id);

  if (updateError) {
    return { error: `${label}: 재고 반영에 실패했습니다.` };
  }

  return {};
}

function revalidateStockInPaths() {
  revalidatePath("/products");
  revalidatePath("/products/stock");
  revalidatePath("/products/stock/list");
  revalidatePath("/products/history");
  revalidatePath("/products/key-stock");
  revalidatePath("/dashboard");
}

export type StockInTextApplyRow = {
  sku: string;
  product_id: string;
  product_name: string;
  quantity: number;
  line_numbers: number[];
};

export type StockInTextMissingRow = {
  sku: string;
  quantity: number;
  line_numbers: number[];
  /** 재고 반영 품목(제품)이면 기존 제품 매칭을 제공합니다 */
  is_stock_product: boolean;
};

export async function registerStockIns(formData: FormData) {
  const parsed = parseStockInLinesJson(String(formData.get("lines_json") ?? ""));
  if (parsed.error || !parsed.lines) {
    return { error: parsed.error ?? "입고 데이터를 확인해 주세요." };
  }

  const supabase = await createClient();
  const denied = await ensureManageProducts(supabase);
  if (denied) return denied;

  for (let index = 0; index < parsed.lines.length; index += 1) {
    const line = parsed.lines[index];
    const lineNumber = index + 1;

    const { data: product } = await supabase
      .from("products")
      .select(
        "id, product_name, stock_quantity, stock_location, stock_yangjae, stock_uiwang",
      )
      .eq("id", line.product_id)
      .single();

    if (!product) {
      return { error: `${lineNumber}번째 줄: 제품을 찾을 수 없습니다.` };
    }

    const result = await applyStockInForProduct(
      supabase,
      product as StockInProductRow,
      line.quantity,
      line.movement_date,
      `${lineNumber}번째 줄`,
    );
    if (result.error) {
      return { error: result.error };
    }
  }

  revalidateStockInPaths();
  redirect("/products/stock/list");
}

export async function registerStockInsFromText(input: {
  movement_date: string;
  text: string;
}): Promise<
  | { error: string }
  | {
      success: true;
      movement_date: string;
      supplier: string | null;
      applied: StockInTextApplyRow[];
      not_found: StockInTextMissingRow[];
      parse_errors: { lineNumber: number; text: string; message: string }[];
    }
> {
  const movement_date = input.movement_date?.trim();
  if (!movement_date) {
    return { error: "입고일을 입력해 주세요." };
  }

  const parsed = parseStockInText(input.text ?? "");
  if (parsed.errors.length > 0 && parsed.lines.length === 0) {
    const first = parsed.errors[0];
    return {
      error: `${first.lineNumber}번째 줄: ${first.message}`,
    };
  }

  if (parsed.lines.length === 0) {
    return { error: "입고할 내용을 한 줄 이상 입력해 주세요." };
  }

  const supabase = await createClient();
  const denied = await ensureManageProducts(supabase);
  if (denied) {
    return { error: denied.error ?? "제품 관리 권한이 없습니다." };
  }

  const applied: StockInTextApplyRow[] = [];
  const not_found: StockInTextMissingRow[] = [];
  const nonStockCategoryNames = await fetchNonStockCategoryNames(supabase);

  for (const line of parsed.lines) {
    const product = await findProductForStockInTextLookup(
      supabase,
      line.sku,
      parsed.supplier,
    );
    if (!product) {
      const isStockProduct = !isNonStockServiceItem(
        { model_name: line.sku, product_name: line.sku },
        nonStockCategoryNames,
      );
      not_found.push({
        sku: line.sku,
        quantity: line.quantity,
        line_numbers: line.lineNumbers,
        is_stock_product: isStockProduct,
      });
      continue;
    }

    const label =
      line.lineNumbers.length > 0
        ? `${line.lineNumbers.join(",")}번째 줄`
        : line.sku;

    const result = await applyStockInForProduct(
      supabase,
      product,
      line.quantity,
      movement_date,
      label,
    );
    if (result.error) {
      return { error: result.error };
    }

    applied.push({
      sku: product.sku,
      product_id: product.id,
      product_name: product.product_name,
      quantity: line.quantity,
      line_numbers: line.lineNumbers,
    });
  }

  if (applied.length > 0) {
    revalidateStockInPaths();
  }

  return {
    success: true,
    movement_date,
    supplier: parsed.supplier,
    applied,
    not_found,
    parse_errors: parsed.errors,
  };
}

export async function registerStockInForProductId(input: {
  product_id: string;
  quantity: number;
  movement_date: string;
}): Promise<{ error?: string; success?: true }> {
  const product_id = input.product_id?.trim();
  const movement_date = input.movement_date?.trim();
  const quantity = Math.round(Number(input.quantity) || 0);

  if (!product_id) return { error: "제품을 찾을 수 없습니다." };
  if (!movement_date) return { error: "입고일을 입력해 주세요." };
  if (quantity <= 0) return { error: "수량은 1 이상이어야 합니다." };

  const supabase = await createClient();
  const denied = await ensureManageProducts(supabase);
  if (denied) return denied;

  const { data: product } = await supabase
    .from("products")
    .select(
      "id, product_name, stock_quantity, stock_location, stock_yangjae, stock_uiwang",
    )
    .eq("id", product_id)
    .maybeSingle();

  if (!product) {
    return { error: "제품을 찾을 수 없습니다." };
  }

  const result = await applyStockInForProduct(
    supabase,
    product as StockInProductRow,
    quantity,
    movement_date,
    "입고",
  );
  if (result.error) {
    return { error: result.error };
  }

  revalidateStockInPaths();
  return { success: true };
}

type StockMovementRow = {
  id: string;
  product_id: string;
  movement_type: string;
  quantity: number;
  stock_before: number;
  stock_after: number;
  movement_date: string | null;
};

async function fetchStockInMovement(
  supabase: Awaited<ReturnType<typeof createClient>>,
  movementId: string,
): Promise<{ movement?: StockMovementRow; error?: string }> {
  const { data: movement } = await supabase
    .from("stock_movements")
    .select(
      "id, product_id, movement_type, quantity, stock_before, stock_after, movement_date",
    )
    .eq("id", movementId)
    .single();

  if (!movement) {
    return { error: "입고 기록을 찾을 수 없습니다." };
  }

  if (movement.movement_type !== "in") {
    return { error: "입고 기록만 수정할 수 있습니다." };
  }

  return { movement: movement as StockMovementRow };
}

async function applyProductStockDelta(
  supabase: Awaited<ReturnType<typeof createClient>>,
  productId: string,
  delta: number,
): Promise<{ error?: string; stockBefore?: number; stockAfter?: number }> {
  if (delta === 0) {
    const { data: product } = await supabase
      .from("products")
      .select("stock_quantity")
      .eq("id", productId)
      .single();

    if (!product) return { error: "제품을 찾을 수 없습니다." };
    return {
      stockBefore: Number(product.stock_quantity) || 0,
      stockAfter: Number(product.stock_quantity) || 0,
    };
  }

  const { data: product } = await supabase
    .from("products")
    .select(
      "stock_quantity, stock_location, stock_yangjae, stock_uiwang",
    )
    .eq("id", productId)
    .single();

  if (!product) return { error: "제품을 찾을 수 없습니다." };

  const stockBefore = Number(product.stock_quantity) || 0;
  let locationPatch: Pick<typeof product, "stock_yangjae" | "stock_uiwang">;

  if (delta > 0) {
    locationPatch = addLocationStock(product, delta);
  } else {
    const deducted = deductLocationStock(product, -delta, true);
    if (!deducted) {
      return { error: "재고 조정에 실패했습니다." };
    }
    locationPatch = deducted.next;
  }

  const stockAfter = sumLocationStock({ ...product, ...locationPatch });

  const { error } = await supabase
    .from("products")
    .update({
      ...locationPatch,
      stock_quantity: stockAfter,
      updated_at: new Date().toISOString(),
    })
    .eq("id", productId);

  if (error) {
    return { error: "제품 재고 업데이트에 실패했습니다." };
  }

  return { stockBefore, stockAfter };
}

export type StockInEditableField = "movement_date" | "quantity" | "product_id";

export async function updateStockInMovement(
  movementId: string,
  field: StockInEditableField,
  rawValue: string,
): Promise<{ error?: string; ok?: boolean }> {
  const id = movementId.trim();
  if (!id) return { error: "입고 기록을 찾을 수 없습니다." };

  const supabase = await createClient();
  const denied = await ensureManageProducts(supabase);
  if (denied) return denied;

  const movementResult = await fetchStockInMovement(supabase, id);
  if (movementResult.error || !movementResult.movement) {
    return { error: movementResult.error ?? "입고 기록을 찾을 수 없습니다." };
  }

  const movement = movementResult.movement;

  if (field === "movement_date") {
    const movement_date = rawValue.trim();
    if (!movement_date) {
      return { error: "입고일을 입력해 주세요." };
    }

    const { error } = await supabase
      .from("stock_movements")
      .update({ movement_date })
      .eq("id", id);

    if (error) {
      if (error.message.includes("movement_date")) {
        return {
          error:
            "입고일 저장에 실패했습니다. supabase/schema-stock-movement-date.sql을 실행해 주세요.",
        };
      }
      return { error: "입고일 수정에 실패했습니다." };
    }

    revalidateStockInPaths();
    return { ok: true };
  }

  if (field === "quantity") {
    const quantity = Math.round(Number(rawValue));
    if (!quantity || quantity <= 0 || Number.isNaN(quantity)) {
      return { error: "수량은 1 이상 입력해 주세요." };
    }

    const delta = quantity - movement.quantity;
    const stockResult = await applyProductStockDelta(
      supabase,
      movement.product_id,
      delta,
    );

    if (stockResult.error) {
      return { error: stockResult.error };
    }

    const { error } = await supabase
      .from("stock_movements")
      .update({
        quantity,
        stock_after: movement.stock_after + delta,
      })
      .eq("id", id);

    if (error) {
      return { error: "입고 수량 수정에 실패했습니다." };
    }

    revalidateStockInPaths();
    return { ok: true };
  }

  const product_id = rawValue.trim();
  if (!product_id) {
    return { error: "제품을 선택해 주세요." };
  }

  if (product_id === movement.product_id) {
    return { ok: true };
  }

  const reverseResult = await applyProductStockDelta(
    supabase,
    movement.product_id,
    -movement.quantity,
  );
  if (reverseResult.error) {
    return { error: reverseResult.error };
  }

  const { data: targetProduct } = await supabase
    .from("products")
    .select("id")
    .eq("id", product_id)
    .single();

  if (!targetProduct) {
    await applyProductStockDelta(
      supabase,
      movement.product_id,
      movement.quantity,
    );
    return { error: "선택한 제품을 찾을 수 없습니다." };
  }

  const stockBeforeResult = await applyProductStockDelta(supabase, product_id, 0);
  if (stockBeforeResult.error || stockBeforeResult.stockBefore === undefined) {
    await applyProductStockDelta(
      supabase,
      movement.product_id,
      movement.quantity,
    );
    return { error: stockBeforeResult.error ?? "제품 재고 확인에 실패했습니다." };
  }

  const stockBefore = stockBeforeResult.stockBefore;
  const applyResult = await applyProductStockDelta(
    supabase,
    product_id,
    movement.quantity,
  );

  if (applyResult.error || applyResult.stockAfter === undefined) {
    await applyProductStockDelta(
      supabase,
      movement.product_id,
      movement.quantity,
    );
    return { error: applyResult.error ?? "제품 재고 반영에 실패했습니다." };
  }

  const { error } = await supabase
    .from("stock_movements")
    .update({
      product_id,
      stock_before: stockBefore,
      stock_after: applyResult.stockAfter,
    })
    .eq("id", id);

  if (error) {
    await applyProductStockDelta(supabase, product_id, -movement.quantity);
    await applyProductStockDelta(
      supabase,
      movement.product_id,
      movement.quantity,
    );
    return { error: "입고 제품 변경에 실패했습니다." };
  }

  revalidateStockInPaths();
  return { ok: true };
}

export async function deleteStockInMovements(
  movementIds: string[],
): Promise<{ error?: string; ok?: boolean; deletedCount?: number }> {
  const ids = [...new Set(movementIds.map((id) => id.trim()).filter(Boolean))];
  if (!ids.length) {
    return { error: "삭제할 입고 기록을 선택해 주세요." };
  }

  const supabase = await createClient();
  const denied = await ensureManageProducts(supabase);
  if (denied) return denied;

  let deletedCount = 0;

  for (const id of ids) {
    const movementResult = await fetchStockInMovement(supabase, id);
    if (movementResult.error || !movementResult.movement) {
      return {
        error: `${movementResult.error ?? "입고 기록을 찾을 수 없습니다."} (ID: ${id})`,
      };
    }

    const movement = movementResult.movement;
    const stockResult = await applyProductStockDelta(
      supabase,
      movement.product_id,
      -movement.quantity,
    );

    if (stockResult.error) {
      return {
        error: `${stockResult.error} (입고 기록 ID: ${id})`,
      };
    }

    const { error } = await supabase
      .from("stock_movements")
      .delete()
      .eq("id", id);

    if (error) {
      await applyProductStockDelta(
        supabase,
        movement.product_id,
        movement.quantity,
      );
      return { error: "입고 기록 삭제에 실패했습니다." };
    }

    deletedCount += 1;
  }

  revalidateStockInPaths();
  return { ok: true, deletedCount };
}

const PRODUCT_DELETE_BLOCKED_BY_SALES_MESSAGE =
  "매출 기록이 있어 삭제할 수 없습니다.";

function resolveProductDeleteError(error: { code?: string; message?: string }) {
  if (error.code === "23503") {
    const message = error.message?.toLowerCase() ?? "";
    if (message.includes("sales")) {
      return PRODUCT_DELETE_BLOCKED_BY_SALES_MESSAGE;
    }
    return "다른 데이터와 연결되어 있어 삭제할 수 없습니다.";
  }

  return "제품 삭제에 실패했습니다. 잠시 후 다시 시도해 주세요.";
}

async function hasLinkedSales(
  supabase: Awaited<ReturnType<typeof createClient>>,
  productIds: string[],
) {
  const { data, error } = await supabase
    .from("sales")
    .select("product_id")
    .in("product_id", productIds)
    .limit(1);

  if (error) {
    console.error("hasLinkedSales error:", error);
    return false;
  }

  return (data?.length ?? 0) > 0;
}

export async function deleteProduct(formData: FormData) {
  const id = String(formData.get("id") ?? "");
  if (!id) return;

  const supabase = await createClient();
  const denied = await ensureManageProducts(supabase);
  if (denied) return;

  if (await hasLinkedSales(supabase, [id])) {
    return;
  }

  const { error } = await supabase.from("products").delete().eq("id", id);
  if (error) {
    console.error("deleteProduct error:", error);
    return;
  }

  revalidatePath("/products");
}

export async function deleteProductsByIds(
  ids: string[],
): Promise<{ error?: string; deletedIds?: string[]; warning?: string }> {
  const uniqueIds = [...new Set(ids.filter(Boolean))];
  if (!uniqueIds.length) {
    return { error: "삭제할 제품이 없습니다." };
  }

  const supabase = await createClient();
  const denied = await ensureManageProducts(supabase);
  if (denied) return denied;

  const { data: linkedSales, error: linkedSalesError } = await supabase
    .from("sales")
    .select("product_id")
    .in("product_id", uniqueIds);

  if (linkedSalesError) {
    console.error("deleteProductsByIds linked sales check:", linkedSalesError);
    return { error: "삭제 전 매출 연결을 확인하지 못했습니다." };
  }

  const blockedIds = new Set(
    (linkedSales ?? [])
      .map((row) => row.product_id)
      .filter((id): id is string => typeof id === "string" && id.length > 0),
  );
  const deletableIds = uniqueIds.filter((id) => !blockedIds.has(id));

  if (deletableIds.length === 0) {
    return { error: PRODUCT_DELETE_BLOCKED_BY_SALES_MESSAGE };
  }

  const { data: deletedRows, error } = await supabase
    .from("products")
    .delete()
    .in("id", deletableIds)
    .select("id");

  if (error) {
    console.error("deleteProductsByIds error:", error);
    return { error: resolveProductDeleteError(error) };
  }

  const deletedIds = (deletedRows ?? [])
    .map((row) => row.id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);

  if (deletedIds.length === 0) {
    return {
      error: "제품이 삭제되지 않았습니다. 권한을 확인하거나 잠시 후 다시 시도해 주세요.",
    };
  }

  revalidatePath("/products");
  revalidatePath("/dashboard");

  const blockedCount = uniqueIds.length - deletableIds.length;
  const notRemovedCount = deletableIds.length - deletedIds.length;
  const warnings: string[] = [];

  if (blockedCount > 0) {
    warnings.push(
      `매출 기록이 있는 ${blockedCount}건은 삭제할 수 없습니다.`,
    );
  }
  if (notRemovedCount > 0) {
    warnings.push(
      `${notRemovedCount}건은 삭제되지 않았습니다. 다른 데이터와 연결되어 있을 수 있습니다.`,
    );
  }

  return {
    deletedIds,
    warning: warnings.length > 0 ? warnings.join(" ") : undefined,
  };
}

export async function bulkUpdateProductFields(
  ids: string[],
  fields: {
    supplier?: string;
    category?: string;
    brand?: string;
  },
): Promise<{ error?: string }> {
  if (!ids.length) {
    return { error: "수정할 제품이 없습니다." };
  }

  const supabase = await createClient();
  const denied = await ensureManageProducts(supabase);
  if (denied) return denied;

  const updateData: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
  };

  if (fields.supplier !== undefined) {
    const supplier = fields.supplier.trim();
    if (!supplier) return { error: "공급처를 입력해 주세요." };
    updateData.supplier = supplier;
  }
  if (fields.category !== undefined) {
    updateData.category = fields.category.trim() || null;
  }
  if (fields.brand !== undefined) {
    updateData.brand = fields.brand.trim() || null;
  }

  if (Object.keys(updateData).length <= 1) {
    return { error: "수정할 항목을 입력해 주세요." };
  }

  const { error } = await supabase
    .from("products")
    .update(updateData)
    .in("id", ids);

  if (error) {
    console.error("bulkUpdateProductFields error:", error);
    return { error: "일괄 수정에 실패했습니다. 잠시 후 다시 시도해 주세요." };
  }

  revalidatePath("/products");
  revalidatePath("/dashboard");

  return {};
}

export async function restoreProducts(
  products: {
    id: string;
    sku: string;
    product_name: string;
    model_name: string;
    brand: string | null;
    category: string | null;
    supplier: string;
    color: string | null;
    product_option: string | null;
    size: string | null;
    purchase_price: number;
    sale_price: number;
    stock_quantity: number;
    min_stock_quantity: number;
    created_at: string;
    updated_at: string;
  }[],
): Promise<{ error?: string }> {
  if (!products.length) {
    return { error: "복원할 제품이 없습니다." };
  }

  const supabase = await createClient();
  const denied = await ensureManageProducts(supabase);
  if (denied) return denied;

  for (const product of products) {
    const { error } = await supabase.from("products").insert({
      id: product.id,
      sku: product.sku,
      product_name: product.product_name,
      model_name: product.model_name,
      brand: product.brand,
      category: product.category,
      supplier: product.supplier,
      color: product.color,
      product_option: product.product_option,
      size: product.size,
      purchase_price: Number(product.purchase_price) || 0,
      sale_price: Number(product.sale_price) || 0,
      stock_quantity: Number(product.stock_quantity) || 0,
      min_stock_quantity: Number(product.min_stock_quantity) || 0,
      created_at: product.created_at,
      updated_at: product.updated_at,
    });

    if (error) {
      console.error("restoreProducts error:", error);
      return {
        error: "제품 복원에 실패했습니다. 잠시 후 다시 시도해 주세요.",
      };
    }
  }

  revalidatePath("/products");
  revalidatePath("/dashboard");

  return {};
}

export async function pasteProducts(
  items: {
    sku: string;
    product_name: string;
    model_name: string;
    brand: string | null;
    category: string | null;
    supplier: string;
    color: string | null;
    product_option: string | null;
    size: string | null;
    purchase_price: number;
    sale_price: number;
    stock_quantity: number;
    min_stock_quantity: number;
  }[],
): Promise<{ ids?: string[]; error?: string }> {
  if (!items.length) {
    return { error: "붙여넣을 제품이 없습니다." };
  }

  const supabase = await createClient();
  const denied = await ensureManageProducts(supabase);
  if (denied) return denied;

  const ids: string[] = [];
  const registrationContext = await createRegistrationSkuContext(
    supabase,
    items.map((item) => item.sku),
  );

  for (const item of items) {
    const resolved = resolveRegistrationSku(
      { sku: item.sku, purchase_price: item.purchase_price },
      registrationContext,
    );

    if ("error" in resolved) {
      return { error: resolved.error };
    }

    const { data, error: dbError } = await supabase
      .from("products")
      .insert({
        sku: resolved.sku,
        product_name: item.product_name,
        model_name: item.model_name,
        brand: item.brand || null,
        category: item.category || null,
        supplier: item.supplier,
        color: item.color || null,
        product_option: item.product_option || null,
        size: item.size || null,
        purchase_price: Number(item.purchase_price) || 0,
        sale_price: Number(item.sale_price) || 0,
        stock_quantity: Number(item.stock_quantity) || 0,
        min_stock_quantity: Number(item.min_stock_quantity) || 0,
      })
      .select("id")
      .single();

    if (dbError || !data) {
      console.error("pasteProducts error:", dbError);
      return {
        error:
          dbError?.code === "23505"
            ? DUPLICATE_SKU_MESSAGE
            : "제품 붙여넣기에 실패했습니다. 잠시 후 다시 시도해 주세요.",
      };
    }

    ids.push(data.id);
  }

  revalidatePath("/products");
  revalidatePath("/dashboard");

  return { ids };
}

export async function duplicateProducts(
  ids: string[],
): Promise<{ ids?: string[]; error?: string }> {
  if (!ids.length) {
    return { error: "복제할 제품을 선택해 주세요." };
  }

  const supabase = await createClient();
  const denied = await ensureManageProducts(supabase);
  if (denied) return denied;

  const { data: products, error: fetchError } = await supabase
    .from("products")
    .select(PRODUCT_LIST_SELECT)
    .in("id", ids);

  if (fetchError) {
    console.error("duplicateProducts fetch error:", fetchError);
    return { error: "복제할 제품을 불러오지 못했습니다." };
  }

  if (!products?.length) {
    return { error: "복제할 제품을 찾을 수 없습니다." };
  }

  const registrationContext = await createDuplicateSkuContext(
    supabase,
    products.map((product) => product.sku),
  );
  const newIds: string[] = [];

  for (const product of products) {
    const resolved = resolveDuplicateSku(
      {
        sku: product.sku,
        purchase_price: Number(product.purchase_price) || 0,
      },
      registrationContext,
    );

    if ("error" in resolved) {
      return { error: resolved.error };
    }

    const { data, error: dbError } = await supabase
      .from("products")
      .insert({
        sku: resolved.sku,
        product_name: product.product_name,
        model_name: product.model_name,
        brand: product.brand || null,
        category: product.category || null,
        supplier: product.supplier,
        color: product.color || null,
        product_option: product.product_option || null,
        size: product.size || null,
        purchase_price: Number(product.purchase_price) || 0,
        sale_price: Number(product.sale_price) || 0,
        stock_quantity: 0,
        min_stock_quantity: Number(product.min_stock_quantity) || 0,
        is_key_stock: product.is_key_stock ?? false,
        stock_location: normalizeStockLocation(product.stock_location),
        stock_yangjae: 0,
        stock_uiwang: 0,
        reserved_quantity: 0,
        keywords: product.keywords || null,
      })
      .select("id")
      .single();

    if (dbError || !data) {
      console.error("duplicateProducts insert error:", dbError);
      return {
        error:
          dbError?.code === "23505"
            ? DUPLICATE_SKU_MESSAGE
            : "제품 복제에 실패했습니다. 잠시 후 다시 시도해 주세요.",
      };
    }

    newIds.push(data.id);
  }

  revalidatePath("/products");
  revalidatePath("/products/key-stock");
  revalidatePath("/dashboard");

  return { ids: newIds };
}

export async function updateKeyStockReserved(
  productId: string,
  rawValue: string,
): Promise<{ error?: string }> {
  void productId;
  void rawValue;
  return {
    error: "예약 수량은 견적 목록의 예약 버튼으로 관리합니다.",
  };
}

export async function toggleKeyStock(
  productId: string,
): Promise<{ error?: string; is_key_stock?: boolean }> {
  if (!productId) {
    return { error: "수정할 제품을 찾을 수 없습니다." };
  }

  const supabase = await createClient();
  const denied = await ensureManageProducts(supabase);
  if (denied) return denied;

  const { data: product } = await supabase
    .from("products")
    .select("is_key_stock")
    .eq("id", productId)
    .single();

  if (!product) {
    return { error: "제품을 찾을 수 없습니다." };
  }

  const next = !product.is_key_stock;

  const { error } = await supabase
    .from("products")
    .update({
      is_key_stock: next,
      updated_at: new Date().toISOString(),
    })
    .eq("id", productId);

  if (error) {
    return { error: "주요 재고 설정 변경에 실패했습니다." };
  }

  revalidatePath("/products");
  revalidatePath("/products/key-stock");

  return { is_key_stock: next };
}

export async function applyKeyStockToProducts(
  ids: string[],
): Promise<{ error?: string; updatedCount?: number }> {
  if (!ids.length) {
    return { error: "적용할 제품이 없습니다." };
  }

  const supabase = await createClient();
  const denied = await ensureManageProducts(supabase);
  if (denied) return denied;

  const { data, error } = await supabase
    .from("products")
    .update({
      is_key_stock: true,
      updated_at: new Date().toISOString(),
    })
    .in("id", ids)
    .select("id");

  if (error) {
    console.error("applyKeyStockToProducts error:", error);
    return { error: "주요 재고 적용에 실패했습니다. 잠시 후 다시 시도해 주세요." };
  }

  revalidatePath("/products");
  revalidatePath("/products/key-stock");
  revalidatePath("/dashboard");

  return { updatedCount: data?.length ?? ids.length };
}

export async function searchProductsForListDropdown(query: string) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { products: [], error: "로그인이 필요합니다." as const };
  }

  const products = await searchProductsForDropdown(supabase, query);
  return { products, error: null };
}

export async function searchProductsForSaleDropdown(query: string) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { products: [], error: "로그인이 필요합니다." as const };
  }

  const products = await searchSaleProductsForDropdown(supabase, query);
  return { products, error: null };
}

export async function getSaleProductById(productId: string) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { product: null, error: "로그인이 필요합니다." as const };
  }

  const product = await fetchSaleProductById(supabase, productId);
  return { product, error: null };
}

export async function createProductForSaleLink(input: {
  product_name: string;
  model_name: string;
  sku: string;
  supplier: string;
  sale_price: number;
  purchase_price: number;
  category?: string;
  brand?: string;
  color?: string;
  product_option?: string;
  size?: string;
}): Promise<{ error: string } | { product: SaleProductOption }> {
  const result = await createInlineProduct({
    ...input,
    stock_quantity: 0,
  });

  if ("error" in result) {
    return result;
  }

  revalidatePath("/products");

  return { product: toSaleProductOption(result.product) };
}

export async function loadProductsListView(input: {
  page: number;
  searchQuery?: string;
  pageSize?: number;
  sort?: ProductListSort;
  categoryFilter?: string;
  brandFilter?: string;
}) {
  const supabase = await createClient();
  const { user } = await getCurrentUserProfile();

  if (!user) {
    return { error: "로그인이 필요합니다." as const };
  }

  const normalized = normalizeProductSearchQuery(input.searchQuery ?? "");
  const requestedPage = Math.max(1, input.page);
  const pageSize = input.pageSize ?? PRODUCT_PAGE_SIZE;
  const categoryFilter = input.categoryFilter?.trim() ?? "";
  const brandFilter = input.brandFilter?.trim() ?? "";

  const view = await fetchProductsListView(supabase, {
    page: requestedPage,
    pageSize,
    searchQuery: normalized.searchQuery,
    sort: input.sort,
    scopeFilters: { category: categoryFilter, brand: brandFilter },
  });

  if (view.searchError) {
    return { error: view.searchError };
  }

  if (view.error) {
    return { error: view.error };
  }

  const { listStats } = view;
  const totalPages = Math.max(
    1,
    Math.ceil(listStats.totalCount / pageSize),
  );
  const currentPage = Math.min(requestedPage, totalPages);
  const reservationsByProductId =
    view.products.length > 0
      ? await fetchProductReservationsByProductIds(
          supabase,
          view.products.map((product) => product.id),
        ).catch(() => ({} as ProductReservationsByProductId))
      : {};

  return {
    products: view.products,
    reservationsByProductId,
    listStats,
    currentPage,
    totalPages,
    searchQuery: normalized.searchQuery,
    categoryFilter,
    brandFilter,
    pageSize,
    error: null,
  };
}
