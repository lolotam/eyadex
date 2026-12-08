import { owner } from "./pdf-job-fixtures.ts";

const kinds = ["claim", "recovery", "heartbeat", "failure"] as const;
type WriteBlock = (typeof kinds)[number];

const conditions: Record<WriteBlock, string> = {
  claim: "NEW.status='running' AND OLD.status<>'running'",
  recovery: "OLD.status='running' AND NEW.status IN ('retry_wait','failed','cancelled')",
  heartbeat:
    "OLD.status='running' AND NEW.status='running' AND NEW.lease_until IS DISTINCT FROM OLD.lease_until",
  failure: "OLD.status='running' AND NEW.status IN ('retry_wait','failed','cancelled')",
};

export function installWriteBlock(kind: WriteBlock, mode: "miss" | "error" = "miss"): void {
  const action = mode === "miss" ? "RETURN NULL" : `RAISE EXCEPTION 'pdf_test_${kind}_error'`;
  owner(`CREATE OR REPLACE FUNCTION p4a_test_${kind}_block() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF ${conditions[kind]} THEN ${action}; END IF; RETURN NEW; END $$;
    DROP TRIGGER IF EXISTS p4a_test_${kind}_block ON invoice_pdf_jobs;
    CREATE TRIGGER p4a_test_${kind}_block BEFORE UPDATE ON invoice_pdf_jobs
      FOR EACH ROW EXECUTE FUNCTION p4a_test_${kind}_block()`);
}

export function clearWriteBlocks(): void {
  for (const kind of kinds) {
    owner(`DROP TRIGGER IF EXISTS p4a_test_${kind}_block ON invoice_pdf_jobs;
      DROP FUNCTION IF EXISTS p4a_test_${kind}_block()`);
  }
}

/**
 * يقفل نافذة الرفع لصف واحد قبل الحارس، عشان `invoice_pdf_upload_guard` يرفضه.
 *
 * جملة التخصيص بتفحص نافذة المهمة (ساعة كاملة)، فصف واحد بيتولّد أكيد؛ المشغّل ده بيغيّر الموعد
 * بعد الفحص وقبل الحارس، فالإخفاق بيبقى من الحارس مش من صفر صفوف. عدّاد الـsequence مش transactional
 * فبيفضل كدليل إن المشغّل اشتغل قبل ما المعاملة ترجع.
 */
export function installUploadDeadlineClose(): void {
  owner(`DROP SEQUENCE IF EXISTS p4a_test_upload_deadline_seq;
    CREATE SEQUENCE p4a_test_upload_deadline_seq;
    GRANT USAGE ON SEQUENCE p4a_test_upload_deadline_seq TO eyadex_app;
    CREATE OR REPLACE FUNCTION p4a_test_upload_deadline() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM nextval('p4a_test_upload_deadline_seq');
        NEW.upload_deadline_at := clock_timestamp() - interval '1 second';
        RETURN NEW;
      END $$;
    DROP TRIGGER IF EXISTS aaa_p4a_test_upload_deadline ON invoice_pdf_upload_attempts;
    CREATE TRIGGER aaa_p4a_test_upload_deadline BEFORE INSERT ON invoice_pdf_upload_attempts
      FOR EACH ROW EXECUTE FUNCTION p4a_test_upload_deadline()`);
}

export function clearUploadDeadlineClose(): void {
  owner(`DROP TRIGGER IF EXISTS aaa_p4a_test_upload_deadline ON invoice_pdf_upload_attempts;
    DROP FUNCTION IF EXISTS p4a_test_upload_deadline();
    DROP SEQUENCE IF EXISTS p4a_test_upload_deadline_seq`);
}

/** عدد الصفوف اللي مشغّل قفل النافذة شافها؛ بيفضل بعد رجوع معاملة الحارس. */
export function uploadDeadlineCloseCount(): number {
  return Number(
    owner(
      "SELECT CASE WHEN is_called THEN last_value ELSE 0 END FROM p4a_test_upload_deadline_seq",
    ),
  );
}
