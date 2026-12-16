"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { createProductInlineList } from "@/app/(main)/products/actions";
import PriceInput from "@/components/price-input";
import ProductFieldSuggestInput from "@/components/product-field-suggest-input";
import {
  EMPTY_PRODUCT_REGISTER_FIELD_SUGGESTIONS,
  type ProductRegisterFieldSuggestions,
} from "@/lib/product-list-scope-filters";

const fieldClass =
  "h-[26px] w-full min-w-0 rounded border border-zinc-300 bg-white px-2 text-[11px] leading-none text-zinc-900 outline-none focus:border-blue-500 dark:border-zinc-600 dark:bg-zinc-900 dark:text-zinc-100";

const labelClass =
  "mb-0.5 block text-[10px] font-semibold leading-none text-zinc-600 dark:text-zinc-400";

const actionButtonClass =
  "inline-flex h-[26px] shrink-0 items-center justify-center rounded border border-zinc-300 bg-white px-2 text-[11px] leading-none font-normal text-zinc-800 hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-40 dark:border-zinc-600 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800";

const submitButtonClass =
  "inline-flex h-[26px] shrink-0 items-center justify-center rounded border border-blue-600 bg-blue-600 px-2 text-[11px] leading-none font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60 dark:border-blue-500 dark:bg-blue-500";

type ProductInlineRegisterPanelProps = {
  suggestions?: ProductRegisterFieldSuggestions;
  onOpenPopup: () => void;
  onRegistered?: (productId: string) => void;
};

function mergeSuggestion(options: string[], value: string) {
  const trimmed = value.trim();
  if (!trimmed) return options;
  if (options.some((option) => option.toLowerCase() === trimmed.toLowerCase())) {
    return options;
  }
  return [...options, trimmed].sort((left, right) =>
    left.localeCompare(right, "ko"),
  );
}

const EMPTY_FORM = {
  supplier: "",
  category: "",
  brand: "",
  product_name: "",
  model_name: "",
  sku: "",
  purchase_price: 0,
  sale_price: 0,
  stock_yangjae: 0,
  stock_uiwang: 0,
};

export default function ProductInlineRegisterPanel({
  suggestions = EMPTY_PRODUCT_REGISTER_FIELD_SUGGESTIONS,
  onOpenPopup,
  onRegistered,
}: ProductInlineRegisterPanelProps) {
  const formRef = useRef<HTMLFormElement>(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [fieldSuggestions, setFieldSuggestions] = useState(suggestions);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  useEffect(() => {
    setFieldSuggestions(suggestions);
  }, [suggestions]);

  function updateField<K extends keyof typeof form>(
    key: K,
    value: (typeof form)[K],
  ) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);

    const formData = new FormData();
    formData.set("supplier", form.supplier);
    formData.set("category", form.category);
    formData.set("brand", form.brand);
    formData.set("product_name", form.product_name);
    formData.set("model_name", form.model_name);
    formData.set("sku", form.sku);
    formData.set("purchase_price", String(form.purchase_price));
    formData.set("sale_price", String(form.sale_price));
    formData.set("stock_yangjae", String(form.stock_yangjae));
    formData.set("stock_uiwang", String(form.stock_uiwang));
    formData.set("min_stock_quantity", "0");

    startTransition(async () => {
      const result = await createProductInlineList(formData);
      if (result.error) {
        setError(result.error);
        return;
      }

      setFieldSuggestions((current) => ({
        suppliers: mergeSuggestion(current.suppliers, form.supplier),
        categories: mergeSuggestion(current.categories, form.category),
        brands: mergeSuggestion(current.brands, form.brand),
      }));
      setForm(EMPTY_FORM);
      formRef.current?.reset();
      if (result.productId) {
        onRegistered?.(result.productId);
      }
    });
  }

  return (
    <div className="relative z-40 border-b border-zinc-200 bg-emerald-50/30 px-3 py-2 dark:border-zinc-700 dark:bg-emerald-950/10">
      <form ref={formRef} onSubmit={handleSubmit} className="space-y-2">
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-[5rem] flex-1">
            <label className={labelClass}>
              공급처 <span className="text-red-500">*</span>
            </label>
            <ProductFieldSuggestInput
              required
              value={form.supplier}
              options={fieldSuggestions.suppliers}
              onChange={(value) => updateField("supplier", value)}
              className={fieldClass}
              placeholder="공급처"
              ariaLabel="공급처"
            />
          </div>
          <div className="min-w-[4.5rem] flex-1">
            <label className={labelClass}>품목</label>
            <ProductFieldSuggestInput
              value={form.category}
              options={fieldSuggestions.categories}
              onChange={(value) => updateField("category", value)}
              className={fieldClass}
              placeholder="품목"
              ariaLabel="품목"
            />
          </div>
          <div className="min-w-[4.5rem] flex-1">
            <label className={labelClass}>브랜드</label>
            <ProductFieldSuggestInput
              value={form.brand}
              options={fieldSuggestions.brands}
              onChange={(value) => updateField("brand", value)}
              className={fieldClass}
              placeholder="브랜드"
              ariaLabel="브랜드"
            />
          </div>
          <div className="min-w-[7rem] flex-[1.4]">
            <label className={labelClass}>
              제품명 <span className="text-red-500">*</span>
            </label>
            <input
              required
              value={form.product_name}
              onChange={(event) =>
                updateField("product_name", event.target.value)
              }
              className={fieldClass}
              placeholder="제품명"
            />
          </div>
          <div className="min-w-[6rem] flex-[1.2]">
            <label className={labelClass}>
              모델명 <span className="text-red-500">*</span>
            </label>
            <input
              required
              value={form.model_name}
              onChange={(event) => updateField("model_name", event.target.value)}
              className={fieldClass}
              placeholder="모델명"
            />
          </div>
          <div className="min-w-[5.5rem] flex-1">
            <label className={labelClass}>
              SKU <span className="text-red-500">*</span>
            </label>
            <input
              required
              value={form.sku}
              onChange={(event) => updateField("sku", event.target.value)}
              className={fieldClass}
              placeholder="SKU"
            />
          </div>
          <div className="min-w-[5rem]">
            <label className={labelClass}>매입가</label>
            <PriceInput
              min={0}
              value={form.purchase_price}
              onChange={(value) => updateField("purchase_price", value)}
              className={fieldClass}
            />
          </div>
          <div className="min-w-[5rem]">
            <label className={labelClass}>소비자가</label>
            <PriceInput
              min={0}
              value={form.sale_price}
              onChange={(value) => updateField("sale_price", value)}
              className={fieldClass}
            />
          </div>
          <div className="w-12">
            <label className={labelClass}>양재</label>
            <input
              type="number"
              value={form.stock_yangjae}
              onChange={(event) =>
                updateField("stock_yangjae", Number(event.target.value) || 0)
              }
              className={fieldClass}
            />
          </div>
          <div className="w-12">
            <label className={labelClass}>의왕</label>
            <input
              type="number"
              value={form.stock_uiwang}
              onChange={(event) =>
                updateField("stock_uiwang", Number(event.target.value) || 0)
              }
              className={fieldClass}
            />
          </div>
          <div className="flex shrink-0 items-end gap-1">
            <button
              type="submit"
              disabled={isPending}
              className={submitButtonClass}
            >
              {isPending ? "등록 중..." : "등록"}
            </button>
            <button
              type="button"
              onClick={onOpenPopup}
              className={actionButtonClass}
            >
              팝업
            </button>
          </div>
        </div>

        {error ? (
          <p className="text-[11px] text-red-600 dark:text-red-400">{error}</p>
        ) : null}
      </form>
    </div>
  );
}
