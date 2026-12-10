"use client";

import { useState, useTransition } from "react";
import { issueModifiedTaxInvoice } from "@/app/(main)/sales/invoice-actions";
import { getTodayIsoDate } from "@/lib/tax-invoice-dates";
import {
  TAX_INVOICE_MODIFY_OPTIONS,
  type TaxInvoiceModifyCode,
} from "@/lib/tax-invoice-modify";
import { formatKRW } from "@/lib/sales-calculator";
import type { TaxInvoiceIssue } from "@/types/tax-invoice";

const buttonClass =
  "rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm font-medium text-zinc-800 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-600 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800";

type TaxInvoiceModifyDialogProps = {
  issue: TaxInvoiceIssue;
  onClose: () => void;
  onIssued: (message: string) => void;
};

export default function TaxInvoiceModifyDialog({
  issue,
  onClose,
  onIssued,
}: TaxInvoiceModifyDialogProps) {
  const [modifyCode, setModifyCode] = useState<TaxInvoiceModifyCode>(4);
  const [writeDate, setWriteDate] = useState(getTodayIsoDate());
  const [error, setError] = useState<string | null>(null);
  const [isIssuing, startIssue] = useTransition();
  const originalWriteDate = issue.write_date.slice(0, 10);
  const effectiveWriteDate = modifyCode === 6 ? originalWriteDate : writeDate;
  const minusAmount = -Math.abs(issue.total_amount);

  function handleIssue() {
    const reason =
      TAX_INVOICE_MODIFY_OPTIONS.find((option) => option.code === modifyCode)?.label ??
      "수정";
    const confirmed = window.confirm(
      `${reason} 사유로 ${formatKRW(minusAmount)}원 수정세금계산서를 발행합니다. 당초 계산서에 연결된 매출은 다시 세금계산서를 발행할 수 있습니다.`,
    );
    if (!confirmed) return;

    setError(null);
    startIssue(async () => {
      const result = await issueModifiedTaxInvoice({
        issueId: issue.id,
        modifyCode,
        writeDate: effectiveWriteDate,
      });
      if ("error" in result && result.error) {
        setError(result.error);
        return;
      }
      onIssued(`${reason} 수정세금계산서를 발행했습니다.`);
    });
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4">
      <div
        role="dialog"
        aria-labelledby="tax-invoice-modify-title"
        className="w-full max-w-lg rounded-2xl border border-zinc-200 bg-white p-5 shadow-xl dark:border-zinc-700 dark:bg-zinc-900"
      >
        <h3
          id="tax-invoice-modify-title"
          className="text-lg font-bold text-zinc-900 dark:text-zinc-100"
        >
          수정세금계산서
        </h3>
        <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
          {issue.partner_name} · 당초 {formatKRW(issue.total_amount)}원 · 승인번호{" "}
          {issue.nts_confirm_num}
        </p>

        <fieldset className="mt-4 space-y-2">
          <legend className="text-sm font-medium text-zinc-800 dark:text-zinc-200">
            수정 사유
          </legend>
          {TAX_INVOICE_MODIFY_OPTIONS.map((option) => (
            <label
              key={option.code}
              className="flex cursor-pointer gap-2 rounded-lg border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-700"
            >
              <input
                type="radio"
                name="modify-code"
                className="mt-1"
                checked={modifyCode === option.code}
                onChange={() => setModifyCode(option.code)}
              />
              <span>
                <span className="font-medium text-zinc-900 dark:text-zinc-100">
                  {option.label}
                </span>
                <span className="mt-0.5 block text-zinc-500">{option.description}</span>
              </span>
            </label>
          ))}
        </fieldset>

        <label className="mt-4 block text-sm font-medium text-zinc-800 dark:text-zinc-200">
          작성일자
          <input
            type="date"
            value={effectiveWriteDate}
            min={originalWriteDate}
            max={getTodayIsoDate()}
            disabled={modifyCode === 6 || isIssuing}
            onChange={(event) => setWriteDate(event.target.value)}
            className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm disabled:bg-zinc-100 dark:border-zinc-600 dark:bg-zinc-950 dark:disabled:bg-zinc-800"
          />
        </label>
        {modifyCode === 6 ? (
          <p className="mt-1 text-xs text-zinc-500">
            이중발급은 작성일자를 당초 계산서와 같게 발행합니다.
          </p>
        ) : null}

        <p className="mt-4 text-sm font-semibold text-red-700 dark:text-red-300">
          발행 금액 {formatKRW(minusAmount)}원
        </p>

        {error ? (
          <p className="mt-3 text-sm text-red-700 dark:text-red-300">{error}</p>
        ) : null}

        <div className="mt-5 flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={isIssuing} className={buttonClass}>
            닫기
          </button>
          <button
            type="button"
            onClick={handleIssue}
            disabled={isIssuing}
            className="rounded-lg bg-zinc-900 px-4 py-2 text-sm font-semibold text-white hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
          >
            {isIssuing ? "발행 중…" : "수정세금계산서 발행"}
          </button>
        </div>
      </div>
    </div>
  );
}
