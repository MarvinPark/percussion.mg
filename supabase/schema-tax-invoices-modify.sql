-- ============================================================
-- 수정세금계산서 (당초 발행 건과 연결)
-- Supabase SQL Editor → New query → 붙여넣기 → Run
-- ============================================================

alter table tax_invoice_issues
  add column if not exists original_issue_id uuid references tax_invoice_issues(id) on delete set null;

alter table tax_invoice_issues
  add column if not exists modify_code smallint;

alter table tax_invoice_issues
  add column if not exists org_nts_confirm_num text;

create index if not exists tax_invoice_issues_original_issue_id_idx
  on tax_invoice_issues (original_issue_id);
