import type { TaxInvoiceDetailItem, TaxInvoiceIssue } from "@/types/tax-invoice";
import type { TaxInvoiceDetailLine } from "@/lib/tax-invoice-calculations";

export const TAX_INVOICE_MODIFY_OPTIONS = [
  {
    code: 4,
    label: "계약의 해제",
    description:
      "공급이 되지 않았거나 계약이 해제된 경우입니다. 당초 금액과 같은 마이너스 계산서 1장을 발행합니다.",
  },
  {
    code: 3,
    label: "환입",
    description:
      "공급한 재화가 반품된 경우입니다. 당초 금액과 같은 마이너스 계산서 1장을 발행합니다.",
  },
  {
    code: 6,
    label: "착오에 의한 이중발급",
    description:
      "잘못 또는 중복 발급한 경우입니다. 작성일자는 당초 계산서와 같아야 합니다.",
  },
] as const;

export type TaxInvoiceModifyCode = (typeof TAX_INVOICE_MODIFY_OPTIONS)[number]["code"];

const POPBILL_STATE_LABELS: Record<string, string> = {
  "100": "임시저장",
  "300": "발행완료",
  "301": "전송전",
  "302": "전송대기",
  "303": "전송중",
  "304": "전송성공",
  "305": "전송실패",
  "600": "발행취소",
};

export function popbillStateCode(state: string | null | undefined) {
  const match = String(state ?? "").match(/\d{3}/);
  return match?.[0] ?? "";
}

export function popbillStateLabel(state: string | null | undefined) {
  const code = popbillStateCode(state);
  if (!code) return state?.trim() || "";
  const label = POPBILL_STATE_LABELS[code];
  return label ? `${label} (${code})` : state?.trim() || code;
}

export function taxInvoiceModifyLabel(code: number | null | undefined) {
  return (
    TAX_INVOICE_MODIFY_OPTIONS.find((option) => option.code === code)?.label ??
    ""
  );
}

export function canCancelIssuedTaxInvoice(issue: {
  cancelled_at: string | null;
  popbill_state: string | null;
  modify_code?: number | null;
  original_issue_id?: string | null;
}) {
  if (issue.cancelled_at || issue.modify_code || issue.original_issue_id) return false;
  const code = popbillStateCode(issue.popbill_state);
  if (code === "600") return false;
  if (code === "300") return true;
  const state = issue.popbill_state ?? "";
  if (state.includes("취소")) return false;
  if (!code && state.includes("발행완료")) return true;
  return false;
}

export function canIssueModifiedTaxInvoice(issue: {
  cancelled_at: string | null;
  popbill_state: string | null;
  modify_code?: number | null;
  original_issue_id?: string | null;
  nts_confirm_num: string | null;
}) {
  if (issue.cancelled_at || issue.modify_code || issue.original_issue_id) return false;
  if (!issue.nts_confirm_num?.trim()) return false;
  return popbillStateCode(issue.popbill_state) === "304";
}

export function modifiedTaxInvoiceWaitMessage(issue: {
  cancelled_at: string | null;
  popbill_state: string | null;
  modify_code?: number | null;
  original_issue_id?: string | null;
}) {
  if (issue.cancelled_at || issue.modify_code || issue.original_issue_id) return null;
  const code = popbillStateCode(issue.popbill_state);
  if (code === "301" || code === "302" || code === "303") {
    return "국세청 전송이 끝나면 수정세금계산서를 발행할 수 있습니다.";
  }
  if (code === "305") {
    return "국세청 전송에 실패했습니다. 수정세금계산서 대신 새로 발행해 주세요.";
  }
  return null;
}

export function taxInvoiceIssueStatusLabel(issue: TaxInvoiceIssue) {
  if (issue.modify_code || issue.original_issue_id) {
    const label = taxInvoiceModifyLabel(issue.modify_code);
    return label ? `수정·${label}` : "수정세금계산서";
  }
  if (issue.cancelled_at) {
    if (issue.cancel_memo?.startsWith("수정세금계산서")) return issue.cancel_memo;
    return "발행취소";
  }
  return popbillStateLabel(issue.popbill_state) || "-";
}

export function isTaxInvoiceModifyCode(value: number): value is TaxInvoiceModifyCode {
  return TAX_INVOICE_MODIFY_OPTIONS.some((option) => option.code === value);
}

export function buildNegativeDetailLines(
  items: TaxInvoiceDetailItem[],
  fallbackName: string,
  purchaseDate: string,
): TaxInvoiceDetailLine[] {
  const source =
    items.length > 0
      ? items
      : [{ name: fallbackName.trim() || "악기", supply_cost: 0, tax_amount: 0 }];

  return source.map((item, index) => {
    const supply = Math.abs(Math.round(item.supply_cost));
    const tax = Math.abs(Math.round(item.tax_amount));
    return {
      serialNum: index + 1,
      purchaseDT: purchaseDate,
      itemName: item.name,
      qty: "-1",
      unitCost: String(supply),
      supplyCost: String(-supply),
      tax: String(-tax),
    };
  });
}
