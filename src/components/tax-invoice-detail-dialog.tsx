"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import {
  cancelTaxInvoiceIssue,
  deleteTaxInvoiceIssue,
  getTaxInvoiceIssuePartner,
  getTaxInvoicePdfUrl,
  refreshTaxInvoicePopbillState,
} from "@/app/(main)/sales/invoice-actions";
import TaxInvoiceModifyDialog from "@/components/tax-invoice-modify-dialog";
import TaxInvoicePreview from "@/components/tax-invoice-preview";
import TaxInvoicePreviewActions from "@/components/tax-invoice-preview-actions";
import { formatKRW } from "@/lib/sales-calculator";
import { buildTaxInvoicePreviewDataFromIssue } from "@/lib/tax-invoice-preview-data";
import { taxInvoicePreviewFrameClassName } from "@/lib/tax-invoice-preview-layout";
import { formatTaxInvoiceDateLabel } from "@/lib/tax-invoice-issues";
import {
  canCancelIssuedTaxInvoice,
  canIssueModifiedTaxInvoice,
  modifiedTaxInvoiceWaitMessage,
  popbillStateLabel,
} from "@/lib/tax-invoice-modify";
import type { BusinessPartner } from "@/types/business-partner";
import type { TaxInvoiceIssue } from "@/types/tax-invoice";

const buttonClass =
  "rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm font-medium text-zinc-800 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-600 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800";

type TaxInvoiceDetailDialogProps = {
  issue: TaxInvoiceIssue;
  canManageSales?: boolean;
  onClose: () => void;
  onUpdated?: () => void;
};

export default function TaxInvoiceDetailDialog({
  issue,
  canManageSales = false,
  onClose,
  onUpdated,
}: TaxInvoiceDetailDialogProps) {
  const [currentIssue, setCurrentIssue] = useState(issue);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [partner, setPartner] = useState<BusinessPartner | null>(null);
  const [showModify, setShowModify] = useState(false);
  const [isCancelling, startCancel] = useTransition();
  const [isDeleting, startDelete] = useTransition();

  useEffect(() => {
    setCurrentIssue(issue);
  }, [issue]);

  useEffect(() => {
    if (!canManageSales || issue.is_test || issue.cancelled_at) return;

    let cancelled = false;
    void refreshTaxInvoicePopbillState({ issueId: issue.id }).then((result) => {
      if (cancelled || !("issue" in result) || !result.issue) return;
      setCurrentIssue(result.issue);
    });

    return () => {
      cancelled = true;
    };
  }, [canManageSales, issue.id, issue.is_test, issue.cancelled_at]);

  useEffect(() => {
    if (!issue.partner_id) {
      setPartner(null);
      return;
    }

    let cancelled = false;

    void getTaxInvoiceIssuePartner(issue.partner_id).then((result) => {
      if (cancelled) return;
      setPartner("error" in result ? null : result.partner);
    });

    return () => {
      cancelled = true;
    };
  }, [issue.partner_id]);

  const previewData = useMemo(
    () => buildTaxInvoicePreviewDataFromIssue(currentIssue, partner),
    [currentIssue, partner],
  );

  const isCancelled = Boolean(currentIssue.cancelled_at);
  const canCancel =
    canManageSales && !currentIssue.is_test && canCancelIssuedTaxInvoice(currentIssue);
  const canModify =
    canManageSales && !currentIssue.is_test && canIssueModifiedTaxInvoice(currentIssue);
  const waitMessage = modifiedTaxInvoiceWaitMessage(currentIssue);
  const canDelete = canManageSales && currentIssue.is_test;

  function handleCancel() {
    const confirmed = window.confirm(
      "이 세금계산서 발행을 취소하시겠습니까? 국세청 전송 전 발행완료 상태에서만 취소할 수 있습니다.",
    );
    if (!confirmed) return;

    setActionError(null);
    setActionMessage(null);
    startCancel(async () => {
      const result = await cancelTaxInvoiceIssue({ issueId: currentIssue.id });
      if ("error" in result) {
        setActionError(result.error ?? "발행 취소에 실패했습니다.");
        return;
      }
      setActionMessage("발행을 취소했습니다.");
      onUpdated?.();
    });
  }

  function handleDelete() {
    const confirmed = window.confirm(
      "이 테스트 발행 내역을 삭제하시겠습니까? 연결된 매출은 다시 세금계산서를 발행할 수 있습니다.",
    );
    if (!confirmed) return;

    setActionError(null);
    setActionMessage(null);
    startDelete(async () => {
      const result = await deleteTaxInvoiceIssue({ issueId: currentIssue.id });
      if ("error" in result) {
        setActionError(result.error ?? "삭제에 실패했습니다.");
        return;
      }
      setActionMessage("테스트 발행 내역을 삭제했습니다.");
      onUpdated?.();
    });
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div
        role="dialog"
        aria-labelledby="tax-invoice-detail-title"
        className="flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-xl dark:border-zinc-700 dark:bg-zinc-900"
      >
        <div className="flex items-start justify-between gap-3 border-b border-zinc-200 px-5 py-4 dark:border-zinc-700">
          <div>
            <h2
              id="tax-invoice-detail-title"
              className="text-lg font-bold text-zinc-900 dark:text-zinc-100"
            >
              세금계산서 상세
            </h2>
            <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
              {currentIssue.partner_name} · {formatKRW(currentIssue.total_amount)}원 ·{" "}
              {formatTaxInvoiceDateLabel(currentIssue.write_date)}
            </p>
            {currentIssue.popbill_state ? (
              <p className="mt-1 text-xs text-zinc-500">
                Popbill 상태: {popbillStateLabel(currentIssue.popbill_state)}
                {currentIssue.nts_confirm_num
                  ? ` · 승인번호 ${currentIssue.nts_confirm_num}`
                  : ""}
              </p>
            ) : null}
            {isCancelled ? (
              <p className="mt-1 text-xs font-medium text-red-600 dark:text-red-300">
                취소됨 {currentIssue.cancel_memo ? `(${currentIssue.cancel_memo})` : ""}
              </p>
            ) : null}
          </div>
          <button type="button" onClick={onClose} className={buttonClass}>
            닫기
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
          <div className={taxInvoicePreviewFrameClassName}>
            <TaxInvoicePreview data={previewData} />
          </div>

          <TaxInvoicePreviewActions
            fileBaseName={`tax-invoice-${currentIssue.mgt_key}`}
            onPopbillPdfDownload={async () => {
              const result = await getTaxInvoicePdfUrl({ mgtKey: currentIssue.mgt_key });
              if ("error" in result) return { error: result.error ?? "PDF URL을 가져오지 못했습니다." };
              return result.url;
            }}
            disabled={isCancelled}
          />

          {canDelete ? (
            <div className="flex justify-end">
              <button
                type="button"
                onClick={handleDelete}
                disabled={isDeleting}
                className="rounded-lg border border-red-300 bg-red-50 px-4 py-2 text-sm font-semibold text-red-700 hover:bg-red-100 disabled:opacity-50 dark:border-red-900 dark:bg-red-950 dark:text-red-300 dark:hover:bg-red-900"
              >
                {isDeleting ? "삭제 중…" : "삭제"}
              </button>
            </div>
          ) : null}

          {waitMessage ? (
            <p className="text-sm text-zinc-600 dark:text-zinc-400">{waitMessage}</p>
          ) : null}

          {canCancel || canModify ? (
            <div className="flex justify-end gap-2">
              {canModify ? (
                <button
                  type="button"
                  onClick={() => {
                    setActionError(null);
                    setShowModify(true);
                  }}
                  className="rounded-lg bg-zinc-900 px-4 py-2 text-sm font-semibold text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
                >
                  수정세금계산서
                </button>
              ) : null}
              {canCancel ? (
                <button
                  type="button"
                  onClick={handleCancel}
                  disabled={isCancelling}
                  className="rounded-lg border border-red-300 bg-red-50 px-4 py-2 text-sm font-semibold text-red-700 hover:bg-red-100 disabled:opacity-50 dark:border-red-900 dark:bg-red-950 dark:text-red-300 dark:hover:bg-red-900"
                >
                  {isCancelling ? "취소 중…" : "발행 취소"}
                </button>
              ) : null}
            </div>
          ) : null}

          {actionMessage ? (
            <p className="text-sm text-green-700 dark:text-green-300">{actionMessage}</p>
          ) : null}
          {actionError ? (
            <p className="text-sm text-red-700 dark:text-red-300">{actionError}</p>
          ) : null}
        </div>
      </div>
      {showModify ? (
        <TaxInvoiceModifyDialog
          issue={currentIssue}
          onClose={() => setShowModify(false)}
          onIssued={(message) => {
            setShowModify(false);
            setActionMessage(message);
            setCurrentIssue((prev) => ({
              ...prev,
              cancelled_at: new Date().toISOString(),
              cancel_memo: "수정세금계산서",
            }));
            onUpdated?.();
          }}
        />
      ) : null}
    </div>
  );
}
