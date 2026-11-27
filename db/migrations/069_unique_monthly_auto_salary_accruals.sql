-- Migration 069: Remove Football Nov 2026 duplicate smart_per_child accrual and enforce uniqueness for active monthly auto accruals

UPDATE salary_transactions
SET is_deleted = true,
    deleted_at = NOW()
WHERE id = '8d95704c-a612-42a7-9634-f328334663c2'
  AND staff_id = '5aac85a1-2e1b-4fed-a1a3-d90528ada0e8'
  AND rate_id = '0fa9b490-d66d-40d4-b29e-a9d53197bce3'
  AND is_deleted = false;

CREATE UNIQUE INDEX IF NOT EXISTS salary_transactions_unique_monthly_auto_idx
  ON salary_transactions (staff_id, rate_id, billing_month, type)
  WHERE is_deleted = false
    AND rate_id IS NOT NULL
    AND billing_month IS NOT NULL
    AND (metadata_json->>'source') IN (
      'smart_per_child',
      'smart_staff',
      'auto_fixed_monthly',
      'auto_fixed_monthly_pct',
      'auto_smart'
    );
