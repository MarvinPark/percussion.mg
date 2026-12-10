"use server";

import {
  fetchBusinessPartnerById,
  normalizeBusinessPartnerInput,
  missingInvoiceFields,
  mapBusinessPartnerRow,
} from "@/lib/business-partners";
import {
  buildTaxInvoiceMgtKey,
  buildTaxInvoicePayload,
  buildDetailListFromItemNames,
  cancelPopbillTaxInvoice,
  canCancelPopbillTaxInvoice,
  detailListToStoredItems,
  extractPopbillNtsConfirmNum,
  extractPopbillTaxInvoiceState,
  getPopbillTaxInvoiceInfo,
  getPopbillTaxInvoicePdfUrl,
  registPopbillTaxInvoice,
  resolveInvoicePartnerContext,
  sendPopbillTaxInvoiceEmail,
  splitVatInclusive,
  validatePartnerForIssue,
} from "@/lib/popbill/taxinvoice";
import { getPopbillEnv, isPopbillConfigured } from "@/lib/popbill/env";
import {
  isTaxInvoicePaymentMethod,
  TAX_INVOICE_PAYMENT_METHOD_NAME,
} from "@/lib/payment-methods";
import {
  assertPopbillReadyForIssue,
  formatPopbillErrorMessage,
  getPopbillIssueStatus,
  type PopbillIssueStatus,
} from "@/lib/popbill/readiness";
import { requirePermission } from "@/lib/profile";
import { createClient } from "@/lib/supabase/server";
import type { BusinessPartner, BusinessPartnerInput } from "@/types/business-partner";
import { revalidatePath } from "next/cache";
import {
  getTodayIsoDate,
  isoDateToPopbillDate,
  validateTaxInvoiceIsoDate,
} from "@/lib/tax-invoice-dates";
import { fetchActiveInvoicedSaleIds, mapTaxInvoiceIssueRow } from "@/lib/tax-invoice-issues";
import {
  buildNegativeDetailLines,
  isTaxInvoiceModifyCode,
  popbillStateCode,
  taxInvoiceModifyLabel,
  type TaxInvoiceModifyCode,
} from "@/lib/tax-invoice-modify";
import type { TaxInvoiceIssue } from "@/types/tax-invoice";

const DEFAULT_ITEM_NAME = "악기";

export type TaxInvoiceIssueContext = {
  saleCount: number;
  totalAmount: number;
  supplyCost: number;
  tax: number;
  displayName: string;
  partnerId: string | null;
  partner: BusinessPartner | null;
  missing: string[];
  invoiceReady: boolean;
};

async function loadSalesForInvoice(saleIds: string[]) {
  const supabase = await createClient();
  const { data: sales, error } = await supabase
    .from("sales")
    .select("id, total_amount, partner_id, business_partner, sold_at, payment_method")
    .in("id", saleIds);

  if (error) {
    return { error: "매출 정보를 불러오지 못했습니다." as const };
  }

  if (!sales?.length || sales.length !== saleIds.length) {
    return { error: "선택한 매출 중 일부를 찾을 수 없습니다." as const };
  }

  return { supabase, sales } as const;
}

function validateSalesPaymentMethodForTaxInvoice(
  sales: Array<{ payment_method?: string | null }>,
) {
  const invalidCount = sales.filter(
    (sale) => !isTaxInvoicePaymentMethod(sale.payment_method),
  ).length;

  if (invalidCount > 0) {
    return {
      error: `결제 수단이 "${TAX_INVOICE_PAYMENT_METHOD_NAME}"인 매출만 세금계산서를 발행할 수 있습니다.`,
    } as const;
  }

  return null;
}

async function validateSalesNotAlreadyInvoiced(
  supabase: Awaited<ReturnType<typeof createClient>>,
  saleIds: string[],
) {
  const { saleIds: invoicedSaleIds, error } = await fetchActiveInvoicedSaleIds(
    supabase,
  );
  if (error) {
    return {
      error: "세금계산서 발행 여부를 확인하지 못했습니다.",
    } as const;
  }

  const invoicedSet = new Set(invoicedSaleIds);
  const alreadyInvoiced = saleIds.filter((id) => invoicedSet.has(id));
  if (alreadyInvoiced.length > 0) {
    return {
      error: "이미 세금계산서가 발행된 매출이 포함되어 있습니다.",
    } as const;
  }

  return null;
}

export async function getTaxInvoiceIssueContext(input: {
  saleIds: string[];
}): Promise<{ context: TaxInvoiceIssueContext } | { error: string }> {
  const saleIds = [...new Set(input.saleIds.map((id) => id.trim()).filter(Boolean))];
  if (saleIds.length === 0) {
    return { error: "발행할 매출을 선택해 주세요." };
  }

  const auth = await requirePermission("manageSales");
  if ("error" in auth) return { error: auth.error ?? "권한이 없습니다." };

  const loaded = await loadSalesForInvoice(saleIds);
  if ("error" in loaded) return { error: loaded.error ?? "매출 정보를 불러오지 못했습니다." };

  const paymentError = validateSalesPaymentMethodForTaxInvoice(loaded.sales);
  if (paymentError) return paymentError;

  const partnerContext = await resolveInvoicePartnerContext(
    loaded.supabase,
    loaded.sales,
  );
  if ("error" in partnerContext) {
    return { error: partnerContext.error };
  }

  const totalAmount = loaded.sales.reduce(
    (sum, sale) => sum + (Number(sale.total_amount) || 0),
    0,
  );
  const { supplyCost, tax } = splitVatInclusive(totalAmount);

  return {
    context: {
      saleCount: loaded.sales.length,
      totalAmount,
      supplyCost,
      tax,
      displayName: partnerContext.displayName,
      partnerId: partnerContext.partner?.id ?? null,
      partner: partnerContext.partner,
      missing: partnerContext.missing,
      invoiceReady: partnerContext.invoiceReady,
    },
  };
}

export async function getTaxInvoiceIssuePartner(partnerId: string) {
  const id = partnerId.trim();
  if (!id) {
    return { error: "거래처 ID가 없습니다." };
  }

  const auth = await requirePermission("manageSales");
  if ("error" in auth) return { error: auth.error ?? "권한이 없습니다." };

  const supabase = await createClient();
  const { partner, error } = await fetchBusinessPartnerById(supabase, id);
  if (error || !partner) {
    return { error: error ?? "거래처 정보를 찾을 수 없습니다." };
  }

  return { partner };
}

export async function savePartnerForTaxInvoiceIssue(input: {
  saleIds: string[];
  partner: BusinessPartnerInput & { partnerId?: string | null };
}) {
  const saleIds = [...new Set(input.saleIds.map((id) => id.trim()).filter(Boolean))];
  if (saleIds.length === 0) {
    return { error: "매출이 선택되지 않았습니다." };
  }

  if (!input.partner.display_name?.trim()) {
    return { error: "거래처명을 입력해 주세요." };
  }

  const auth = await requirePermission("manageSales");
  if ("error" in auth) return { error: auth.error ?? "권한이 없습니다." };

  const normalized = normalizeBusinessPartnerInput(input.partner);
  if (!normalized.display_name) {
    return { error: "거래처명을 입력해 주세요." };
  }

  const loaded = await loadSalesForInvoice(saleIds);
  if ("error" in loaded) return { error: loaded.error ?? "매출 정보를 불러오지 못했습니다." };

  const supabase = loaded.supabase;
  const partnerId = input.partner.partnerId?.trim() ?? "";
  const now = new Date().toISOString();
  let savedPartnerId = partnerId;

  if (partnerId) {
    const { error: updateError } = await supabase
      .from("business_partners")
      .update({
        ...normalized,
        updated_at: now,
      })
      .eq("id", partnerId);

    if (updateError) {
      return { error: "거래처 정보 저장에 실패했습니다." };
    }
  } else {
    const { data: created, error: insertError } = await supabase
      .from("business_partners")
      .insert({
        ...normalized,
        source: "sale",
        last_used_at: now,
      })
      .select("id")
      .single();

    if (insertError || !created) {
      return { error: "거래처 등록에 실패했습니다." };
    }

    savedPartnerId = String(created.id);
  }

  const { error: linkError } = await supabase
    .from("sales")
    .update({
      partner_id: savedPartnerId,
      business_partner: normalized.display_name,
    })
    .in("id", saleIds);

  if (linkError) {
    return { error: "매출에 거래처를 연결하지 못했습니다." };
  }

  const { data: partnerRow, error: fetchError } = await supabase
    .from("business_partners")
    .select("*")
    .eq("id", savedPartnerId)
    .single();

  if (fetchError || !partnerRow) {
    return { error: "저장된 거래처 정보를 불러오지 못했습니다." };
  }

  const partner = mapBusinessPartnerRow(partnerRow);

  const missing = partner.invoice_ready ? [] : missingInvoiceFields(partner);

  revalidatePath("/sales");
  revalidatePath("/partners");

  return {
    success: true as const,
    partnerId: savedPartnerId,
    partner,
    missing,
    invoiceReady: partner.invoice_ready,
  };
}

export async function getTaxInvoicePopbillStatus(): Promise<
  PopbillIssueStatus | { error: string }
> {
  const auth = await requirePermission("manageSales");
  if ("error" in auth) return { error: auth.error ?? "권한이 없습니다." };

  if (!isPopbillConfigured()) {
    return {
      error:
        "Popbill 환경 변수가 설정되지 않았습니다. POPBILL_LINK_ID, POPBILL_SECRET_KEY, POPBILL_CORP_NUM을 확인해 주세요.",
    };
  }

  try {
    return await getPopbillIssueStatus();
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : "Popbill 상태를 확인하지 못했습니다.",
    };
  }
}

export async function issueTaxInvoiceFromSales(input: {
  saleIds: string[];
  itemNames?: string[];
  purposeType?: "영수" | "청구";
  writeDate?: string;
  itemPurchaseDate?: string;
  recipientEmail?: string;
  partner?: (BusinessPartnerInput & { partnerId?: string | null }) | null;
}) {
  const saleIds = [...new Set(input.saleIds.map((id) => id.trim()).filter(Boolean))];
  if (saleIds.length === 0) {
    return { error: "발행할 매출을 선택해 주세요." };
  }

  if (!isPopbillConfigured()) {
    return {
      error:
        "Popbill 환경 변수가 설정되지 않았습니다. POPBILL_LINK_ID, POPBILL_SECRET_KEY, POPBILL_CORP_NUM을 확인해 주세요.",
    };
  }

  const auth = await requirePermission("manageSales");
  if ("error" in auth) return { error: auth.error ?? "권한이 없습니다." };

  if (input.partner) {
    const saveResult = await savePartnerForTaxInvoiceIssue({
      saleIds,
      partner: input.partner,
    });
    if ("error" in saveResult) {
      return { error: saveResult.error };
    }
    if (!saveResult.invoiceReady) {
      return {
        error: `세금계산서 발행 정보가 부족합니다: ${saveResult.missing.join(", ")}`,
        partnerId: saveResult.partnerId,
      };
    }
  }

  const loaded = await loadSalesForInvoice(saleIds);
  if ("error" in loaded) return { error: loaded.error ?? "매출 정보를 불러오지 못했습니다." };

  const paymentError = validateSalesPaymentMethodForTaxInvoice(loaded.sales);
  if (paymentError) return paymentError;

  const invoicedError = await validateSalesNotAlreadyInvoiced(
    loaded.supabase,
    saleIds,
  );
  if (invoicedError) return invoicedError;

  const partnerContext = await resolveInvoicePartnerContext(
    loaded.supabase,
    loaded.sales,
  );
  if ("error" in partnerContext) {
    return { error: partnerContext.error };
  }

  if (!partnerContext.partner) {
    return {
      error: "거래처 정보를 입력한 뒤 발행해 주세요.",
    };
  }

  const validation = validatePartnerForIssue(partnerContext.partner);
  if (!("ok" in validation)) {
    return { error: validation.error, partnerId: validation.partnerId };
  }

  const totalAmount = loaded.sales.reduce(
    (sum, sale) => sum + (Number(sale.total_amount) || 0),
    0,
  );

  if (totalAmount <= 0) {
    return { error: "발행할 금액이 0원입니다." };
  }

  const writeDateIso = input.writeDate?.trim() || getTodayIsoDate();
  const itemPurchaseDateIso =
    input.itemPurchaseDate?.trim() || writeDateIso;

  const writeDateError = validateTaxInvoiceIsoDate(writeDateIso);
  if (writeDateError) {
    return { error: `작성일자: ${writeDateError}` };
  }

  const itemDateError = validateTaxInvoiceIsoDate(itemPurchaseDateIso);
  if (itemDateError) {
    return { error: `품목일자: ${itemDateError}` };
  }

  const itemNames = (input.itemNames ?? [])
    .map((name) => name.trim())
    .filter(Boolean);
  const resolvedItemNames = itemNames.length > 0 ? itemNames : [DEFAULT_ITEM_NAME];
  const mgtKey = buildTaxInvoiceMgtKey(saleIds);
  const recipientEmail = input.recipientEmail?.trim() ?? "";

  const taxinvoice = buildTaxInvoicePayload({
    partner: partnerContext.partner,
    totalAmount,
    itemNames: resolvedItemNames,
    writeDate: isoDateToPopbillDate(writeDateIso),
    itemPurchaseDate: isoDateToPopbillDate(itemPurchaseDateIso),
    mgtKey,
    purposeType: input.purposeType,
    buyerEmail: recipientEmail || undefined,
  });

  const readiness = await assertPopbillReadyForIssue();
  if ("error" in readiness) {
    return { error: readiness.error };
  }

  const { supplyCost, tax: taxAmount } = splitVatInclusive(totalAmount);
  const purposeType = input.purposeType ?? "영수";
  const detailList = buildDetailListFromItemNames(
    resolvedItemNames,
    totalAmount,
    isoDateToPopbillDate(itemPurchaseDateIso),
  );
  const storedDetailItems = detailListToStoredItems(detailList);
  const itemName = resolvedItemNames.join(", ");

  try {
    const result = await registPopbillTaxInvoice(taxinvoice);

    let popbillInfo = null;
    try {
      popbillInfo = await getPopbillTaxInvoiceInfo(mgtKey);
    } catch {
      popbillInfo = null;
    }

    if (recipientEmail) {
      try {
        await sendPopbillTaxInvoiceEmail(mgtKey, recipientEmail);
      } catch (emailError) {
        console.error("세금계산서 이메일 전송 실패:", emailError);
      }
    }

    const ntsConfirmNum =
      extractPopbillNtsConfirmNum(popbillInfo ?? {}) ??
      (result.ntsconfirmNum as string | undefined) ??
      (result.confirmNum as string | undefined) ??
      null;
    const popbillState = extractPopbillTaxInvoiceState(popbillInfo ?? {});
    const popbillCode =
      typeof result.code === "number"
        ? result.code
        : Number(result.code) || null;
    const popbillMessage =
      result.message != null ? String(result.message) : null;

    const partner = partnerContext.partner;
    const { data: inserted, error: insertError } = await loaded.supabase
      .from("tax_invoice_issues")
      .insert({
        mgt_key: mgtKey,
        partner_id: partner.id,
        partner_name: partner.display_name,
        partner_corp_num: partner.corp_num,
        partner_email: recipientEmail || partner.invoice_email || partner.contact_email,
        sale_ids: saleIds,
        sale_count: loaded.sales.length,
        item_name: itemName,
        detail_items: storedDetailItems,
        purpose_type: purposeType,
        write_date: writeDateIso,
        item_purchase_date: itemPurchaseDateIso,
        total_amount: totalAmount,
        supply_cost: supplyCost,
        tax_amount: taxAmount,
        nts_confirm_num: ntsConfirmNum,
        popbill_code: popbillCode,
        popbill_message: popbillMessage,
        popbill_state: popbillState,
        issued_by_user_id: auth.userId,
        issued_by_name: auth.name,
        is_test: getPopbillEnv().isTest,
      })
      .select("id")
      .single();

    if (insertError) {
      console.error("세금계산서 발행 내역 저장 실패:", insertError.message);
    }

    revalidatePath("/sales");
    revalidatePath("/sales/tax-invoices");

    return {
      success: true as const,
      issueId: inserted?.id ? String(inserted.id) : null,
      mgtKey,
      ntsConfirmNum,
      popbillState,
      totalAmount,
      itemName,
      detailItems: storedDetailItems,
      saleCount: loaded.sales.length,
      partnerName: partner.display_name,
      recipientEmail: recipientEmail || partner.invoice_email || partner.contact_email,
      writeDate: writeDateIso,
      itemPurchaseDate: itemPurchaseDateIso,
      purposeType,
    };
  } catch (error) {
    return { error: formatPopbillErrorMessage(error) };
  }
}

export async function getTaxInvoicePdfUrl(input: { mgtKey: string }) {
  const auth = await requirePermission("manageSales");
  if ("error" in auth) return { error: auth.error ?? "권한이 없습니다." };

  if (!isPopbillConfigured()) {
    return { error: "Popbill 환경 변수가 설정되지 않았습니다." };
  }

  const mgtKey = input.mgtKey.trim();
  if (!mgtKey) {
    return { error: "문서번호가 없습니다." };
  }

  try {
    const url = await getPopbillTaxInvoicePdfUrl(mgtKey);
    return { url };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : "PDF URL을 가져오지 못했습니다.",
    };
  }
}

const MODIFY_SCHEMA_HINT =
  "수정세금계산서 저장 컬럼이 없습니다. Supabase SQL Editor에서 supabase/schema-tax-invoices-modify.sql 을 실행해 주세요.";

function isMissingModifyColumnError(message: string | undefined) {
  if (!message) return false;
  return /original_issue_id|modify_code|org_nts_confirm_num/.test(message);
}

export async function refreshTaxInvoicePopbillState(input: { issueId: string }) {
  const auth = await requirePermission("manageSales");
  if ("error" in auth) return { error: auth.error ?? "권한이 없습니다." };

  const supabase = await createClient();
  const { data: row, error: fetchError } = await supabase
    .from("tax_invoice_issues")
    .select("*")
    .eq("id", input.issueId)
    .maybeSingle();

  if (fetchError || !row) {
    return { error: "발행 내역을 찾을 수 없습니다." };
  }

  const issue = mapTaxInvoiceIssueRow(row);
  if (!isPopbillConfigured() || issue.is_test) {
    return { issue };
  }

  try {
    const info = await getPopbillTaxInvoiceInfo(issue.mgt_key);
    const popbillState = extractPopbillTaxInvoiceState(info) ?? issue.popbill_state;
    const ntsConfirmNum =
      extractPopbillNtsConfirmNum(info) ?? issue.nts_confirm_num;

    if (
      popbillState !== issue.popbill_state ||
      ntsConfirmNum !== issue.nts_confirm_num
    ) {
      await supabase
        .from("tax_invoice_issues")
        .update({
          popbill_state: popbillState,
          nts_confirm_num: ntsConfirmNum,
        })
        .eq("id", issue.id);
    }

    return {
      issue: {
        ...issue,
        popbill_state: popbillState,
        nts_confirm_num: ntsConfirmNum,
      },
    };
  } catch {
    return { issue };
  }
}

export async function issueModifiedTaxInvoice(input: {
  issueId: string;
  modifyCode: TaxInvoiceModifyCode;
  writeDate?: string;
}) {
  const auth = await requirePermission("manageSales");
  if ("error" in auth) return { error: auth.error ?? "권한이 없습니다." };

  if (!isPopbillConfigured()) {
    return { error: "Popbill 환경 변수가 설정되지 않았습니다." };
  }

  if (!isTaxInvoiceModifyCode(input.modifyCode)) {
    return { error: "수정 사유를 선택해 주세요." };
  }

  const supabase = await createClient();
  const { data: row, error: fetchError } = await supabase
    .from("tax_invoice_issues")
    .select("*")
    .eq("id", input.issueId)
    .maybeSingle();

  if (fetchError || !row) {
    return { error: "발행 내역을 찾을 수 없습니다." };
  }

  const issue = mapTaxInvoiceIssueRow(row);
  if (issue.cancelled_at) {
    return { error: "이미 취소되었거나 수정세금계산서가 발행된 건입니다." };
  }
  if (issue.modify_code || issue.original_issue_id) {
    return { error: "수정세금계산서에는 다시 수정세금계산서를 발행할 수 없습니다." };
  }
  if (issue.is_test) {
    return { error: "테스트 발행 건은 수정세금계산서 대신 삭제해 주세요." };
  }

  const { data: existingModify, error: existingError } = await supabase
    .from("tax_invoice_issues")
    .select("id")
    .eq("original_issue_id", issue.id)
    .limit(1);

  if (existingError) {
    if (isMissingModifyColumnError(existingError.message)) {
      return { error: MODIFY_SCHEMA_HINT };
    }
    return { error: "기존 수정세금계산서를 확인하지 못했습니다." };
  }
  if (existingModify && existingModify.length > 0) {
    return { error: "이미 수정세금계산서가 발행된 건입니다." };
  }

  let orgNtsConfirmNum = issue.nts_confirm_num?.trim() ?? "";
  let liveState = issue.popbill_state;
  let liveCode = popbillStateCode(issue.popbill_state);
  try {
    const info = await getPopbillTaxInvoiceInfo(issue.mgt_key);
    orgNtsConfirmNum = extractPopbillNtsConfirmNum(info) ?? orgNtsConfirmNum;
    liveState = extractPopbillTaxInvoiceState(info) ?? liveState;
    liveCode = popbillStateCode(
      info.stateCode != null ? String(info.stateCode) : liveState,
    );
  } catch {
    liveState = issue.popbill_state;
    liveCode = popbillStateCode(issue.popbill_state);
  }

  if (!orgNtsConfirmNum) {
    return { error: "당초 국세청 승인번호가 없어 수정세금계산서를 발행할 수 없습니다." };
  }
  if (liveCode !== "304") {
    return {
      error:
        "국세청 전송성공 상태에서만 수정세금계산서를 발행할 수 있습니다. 전송이 끝날 때까지 기다려 주세요.",
    };
  }

  if (!issue.partner_id) {
    return { error: "거래처 정보가 없어 수정세금계산서를 발행할 수 없습니다." };
  }

  const { partner, error: partnerError } = await fetchBusinessPartnerById(
    supabase,
    issue.partner_id,
  );
  if (partnerError || !partner) {
    return { error: partnerError ?? "거래처 정보를 찾을 수 없습니다." };
  }

  const validation = validatePartnerForIssue(partner);
  if (!("ok" in validation)) {
    return { error: validation.error };
  }

  const writeDateIso =
    input.modifyCode === 6
      ? issue.write_date.slice(0, 10)
      : input.writeDate?.trim() || getTodayIsoDate();
  const writeDateError = validateTaxInvoiceIsoDate(writeDateIso);
  if (writeDateError) {
    return { error: `작성일자: ${writeDateError}` };
  }
  if (input.modifyCode !== 6 && writeDateIso < issue.write_date.slice(0, 10)) {
    return { error: "작성일자는 당초 세금계산서 작성일 이후여야 합니다." };
  }

  const supplyCost = -Math.abs(Math.round(issue.supply_cost));
  const taxAmount = -Math.abs(Math.round(issue.tax_amount));
  const totalAmount = supplyCost + taxAmount;
  const purchaseDate = isoDateToPopbillDate(writeDateIso);
  const sourceItems =
    issue.detail_items.length > 0
      ? issue.detail_items
      : [
          {
            name: issue.item_name || "악기",
            supply_cost: issue.supply_cost,
            tax_amount: issue.tax_amount,
          },
        ];
  const detailList = buildNegativeDetailLines(
    sourceItems,
    issue.item_name,
    purchaseDate,
  );
  const detailSupply = detailList.reduce(
    (sum, line) => sum + (Number(line.supplyCost) || 0),
    0,
  );
  const detailTax = detailList.reduce((sum, line) => sum + (Number(line.tax) || 0), 0);
  if (detailSupply !== supplyCost || detailTax !== taxAmount) {
    return { error: "품목 금액 합계가 당초 세금계산서와 맞지 않습니다." };
  }

  const reasonLabel = taxInvoiceModifyLabel(input.modifyCode);
  const mgtKey = `TM-${getTodayIsoDate().replace(/-/g, "")}-${issue.id.replace(/-/g, "").slice(0, 6)}${Math.random().toString(36).slice(2, 6)}`.slice(0, 24);
  const basePayload = buildTaxInvoicePayload({
    partner,
    totalAmount: Math.abs(totalAmount),
    itemNames: detailList.map((line) => line.itemName),
    writeDate: isoDateToPopbillDate(writeDateIso),
    itemPurchaseDate: purchaseDate,
    mgtKey,
    purposeType: issue.purpose_type,
    buyerEmail: issue.partner_email ?? undefined,
  });
  const taxinvoice = {
    ...basePayload,
    supplyCostTotal: String(supplyCost),
    taxTotal: String(taxAmount),
    totalAmount: String(totalAmount),
    detailList,
    modifyCode: input.modifyCode,
    orgNTSConfirmNum: orgNtsConfirmNum,
    remark1: isoDateToPopbillDate(issue.write_date.slice(0, 10)),
  };

  const readiness = await assertPopbillReadyForIssue();
  if ("error" in readiness) {
    return { error: readiness.error };
  }

  try {
    const result = await registPopbillTaxInvoice(taxinvoice);
    let popbillInfo = null;
    try {
      popbillInfo = await getPopbillTaxInvoiceInfo(mgtKey);
    } catch {
      popbillInfo = null;
    }

    const recipientEmail = issue.partner_email?.trim() ?? "";
    if (recipientEmail) {
      try {
        await sendPopbillTaxInvoiceEmail(mgtKey, recipientEmail);
      } catch (emailError) {
        console.error("수정세금계산서 이메일 전송 실패:", emailError);
      }
    }

    const ntsConfirmNum =
      extractPopbillNtsConfirmNum(popbillInfo ?? {}) ??
      (result.ntsconfirmNum as string | undefined) ??
      null;
    const popbillState = extractPopbillTaxInvoiceState(popbillInfo ?? {});
    const storedDetailItems = detailListToStoredItems(detailList);
    const cancelMemo = `수정세금계산서(${reasonLabel})`;

    const { error: insertError } = await supabase.from("tax_invoice_issues").insert({
      mgt_key: mgtKey,
      partner_id: partner.id,
      partner_name: issue.partner_name,
      partner_corp_num: issue.partner_corp_num,
      partner_email: recipientEmail || null,
      sale_ids: issue.sale_ids,
      sale_count: issue.sale_count,
      item_name: issue.item_name,
      detail_items: storedDetailItems,
      purpose_type: issue.purpose_type,
      write_date: writeDateIso,
      item_purchase_date: writeDateIso,
      total_amount: totalAmount,
      supply_cost: supplyCost,
      tax_amount: taxAmount,
      nts_confirm_num: ntsConfirmNum,
      popbill_code: typeof result.code === "number" ? result.code : Number(result.code) || null,
      popbill_message: result.message != null ? String(result.message) : null,
      popbill_state: popbillState,
      original_issue_id: issue.id,
      modify_code: input.modifyCode,
      org_nts_confirm_num: orgNtsConfirmNum,
      issued_by_user_id: auth.userId,
      issued_by_name: auth.name,
      is_test: getPopbillEnv().isTest,
    });

    if (insertError) {
      console.error("수정세금계산서 내역 저장 실패:", insertError.message);
      if (isMissingModifyColumnError(insertError.message)) {
        return { error: MODIFY_SCHEMA_HINT };
      }
      return { error: "Popbill 발행은 완료했지만 내역 저장에 실패했습니다." };
    }

    const { error: updateError } = await supabase
      .from("tax_invoice_issues")
      .update({
        cancelled_at: new Date().toISOString(),
        cancel_memo: cancelMemo,
        popbill_state: liveState,
        nts_confirm_num: orgNtsConfirmNum,
      })
      .eq("id", issue.id);

    if (updateError) {
      return { error: "수정세금계산서는 발행됐지만 당초 건 상태 저장에 실패했습니다." };
    }

    revalidatePath("/sales");
    revalidatePath("/sales/tax-invoices");
    return { success: true as const, mgtKey, ntsConfirmNum };
  } catch (error) {
    return { error: formatPopbillErrorMessage(error) };
  }
}

export async function cancelTaxInvoiceIssue(input: {
  issueId: string;
  memo?: string;
}) {
  const auth = await requirePermission("manageSales");
  if ("error" in auth) return { error: auth.error ?? "권한이 없습니다." };

  if (!isPopbillConfigured()) {
    return { error: "Popbill 환경 변수가 설정되지 않았습니다." };
  }

  const supabase = await createClient();
  const { data: row, error: fetchError } = await supabase
    .from("tax_invoice_issues")
    .select("*")
    .eq("id", input.issueId)
    .maybeSingle();

  if (fetchError || !row) {
    return { error: "발행 내역을 찾을 수 없습니다." };
  }

  const issue = mapTaxInvoiceIssueRow(row);
  if (issue.cancelled_at) {
    return { error: "이미 취소된 세금계산서입니다." };
  }

  let popbillInfo = null;
  try {
    popbillInfo = await getPopbillTaxInvoiceInfo(issue.mgt_key);
  } catch (error) {
    return { error: formatPopbillErrorMessage(error) };
  }

  if (!canCancelPopbillTaxInvoice(issue, popbillInfo)) {
    const liveCode = popbillStateCode(
      popbillInfo?.stateCode != null
        ? String(popbillInfo.stateCode)
        : extractPopbillTaxInvoiceState(popbillInfo ?? {}) ?? "",
    );
    if (liveCode === "304") {
      return {
        error:
          "국세청 전송이 완료되어 발행취소할 수 없습니다. 수정세금계산서를 발행해 주세요.",
      };
    }
    return {
      error:
        "국세청 전송 전 발행완료 상태에서만 발행취소할 수 있습니다. 전송이 끝났다면 수정세금계산서를 발행해 주세요.",
    };
  }

  const memo = input.memo?.trim() || "Percy에서 발행 취소";

  try {
    await cancelPopbillTaxInvoice(issue.mgt_key, memo);

    let nextInfo = null;
    try {
      nextInfo = await getPopbillTaxInvoiceInfo(issue.mgt_key);
    } catch {
      nextInfo = null;
    }

    const { error: updateError } = await supabase
      .from("tax_invoice_issues")
      .update({
        cancelled_at: new Date().toISOString(),
        cancel_memo: memo,
        popbill_state:
          extractPopbillTaxInvoiceState(nextInfo ?? {}) ?? "발행취소",
      })
      .eq("id", issue.id);

    if (updateError) {
      return { error: "Popbill 취소는 완료했지만 내역 저장에 실패했습니다." };
    }

    revalidatePath("/sales/tax-invoices");
    return { success: true as const };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : "발행 취소에 실패했습니다.",
    };
  }
}

export async function deleteTaxInvoiceIssue(input: { issueId: string }) {
  const auth = await requirePermission("manageSales");
  if ("error" in auth) return { error: auth.error ?? "권한이 없습니다." };

  const supabase = await createClient();
  const { data: row, error: fetchError } = await supabase
    .from("tax_invoice_issues")
    .select("*")
    .eq("id", input.issueId)
    .maybeSingle();

  if (fetchError || !row) {
    return { error: "발행 내역을 찾을 수 없습니다." };
  }

  const issue = mapTaxInvoiceIssueRow(row);
  if (!issue.is_test) {
    return { error: "테스트 환경 발행 건만 삭제할 수 있습니다." };
  }

  if (isPopbillConfigured() && !issue.cancelled_at) {
    try {
      await cancelPopbillTaxInvoice(issue.mgt_key, "Percy 테스트 발행 삭제");
    } catch {
      // 테스트 정리는 Popbill 취소 실패 시에도 DB에서 제거합니다.
    }
  }

  const { error: deleteError } = await supabase
    .from("tax_invoice_issues")
    .delete()
    .eq("id", issue.id);

  if (deleteError) {
    return { error: "발행 내역 삭제에 실패했습니다." };
  }

  revalidatePath("/sales");
  revalidatePath("/sales/tax-invoices");
  return { success: true as const };
}

export async function getTaxInvoiceIssueById(input: {
  issueId: string;
}): Promise<{ issue: TaxInvoiceIssue } | { error: string }> {
  const auth = await requirePermission("manageSales");
  if ("error" in auth) return { error: auth.error ?? "권한이 없습니다." };

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("tax_invoice_issues")
    .select("*")
    .eq("id", input.issueId)
    .maybeSingle();

  if (error || !data) {
    return { error: "발행 내역을 찾을 수 없습니다." };
  }

  return { issue: mapTaxInvoiceIssueRow(data) };
}
