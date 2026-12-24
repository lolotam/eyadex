import { sql, type Database } from "@eyadex/db";

import type { PdfFenceAnswer, PdfJobFence } from "../ports/pdf-job-store.ts";
import { assertLeaseCurrent, PdfFenceMiss, lockLiveRow } from "./pg-pdf-fence.ts";

/**
 * يُقاعد مهمة PDF حيّة يملكها النداء: `running → superseded` بسياج زائد واحد.
 *
 * معاملة عيادة واحدة: قفل صف المهمة والسياج الكامل الحي (`lockLiveRow`)، ثم كتابة بتكرر نفس
 * الشروط. `attempt` و`retry_count` ما بيتغيروش، وأي جدول تاني ما بيتلمش. صفر صفوف بيرجّع
 * المعاملة، والرد بيتبني من إعادة قراءة في معاملة جديدة.
 *
 * الكتابة بتفضّي خانة العيادة وبتستنّى على صف السعة العالمي؛ التأجير والمهلة الملتقطان تحت
 * القفل بيتقارنوا بالساعة بعدها (`assertLeaseCurrent`، #206). تأجير فات في الانتظار بيرجّع
 * المعاملة كلها، فالمهمة تفضل `running` لاستعادة انتهاء التأجير، والرد `lost_lease`.
 *
 * @param db قاعدة البيانات
 * @param fence سياج المحاولة الكامل
 * @returns `applied`، أو `own_success` لو المهمة `superseded` بالفعل بنفس المحاولة وسياج زائد
 *   واحد، أو `lost_lease` في أي حالة تانية
 */
export async function supersedePdfJob(db: Database, fence: PdfJobFence): Promise<PdfFenceAnswer> {
  try {
    return await db.withTenant(fence.clinicId, async (tx) => {
      const current = await lockLiveRow(tx, fence);
      const updated = await tx.execute<{ id: string }>(sql`UPDATE invoice_pdf_jobs
        SET status='superseded',error_code='superseded',fence=fence+1,lease_token=NULL,
          lease_until=NULL,deadline_at=NULL,next_attempt_at=NULL,clinic_slot=NULL,ready_until=NULL,
          cleanup_due_at=clock_timestamp()
        WHERE clinic_id=${fence.clinicId} AND id=${fence.jobId} AND status='running'
          AND attempt=${fence.attempt} AND fence=${String(fence.fence)}
          AND lease_token=${fence.leaseToken}::uuid
          AND lease_until>clock_timestamp() AND deadline_at>clock_timestamp()
        RETURNING id`);
      if (updated.length !== 1) throw new PdfFenceMiss();
      await assertLeaseCurrent(tx, current);
      return { kind: "applied" };
    });
  } catch (error) {
    if (!(error instanceof PdfFenceMiss)) throw error;
    return rereadSuperseded(db, fence);
  }
}

/**
 * إعادة القراءة بتجاوب `own_success` بس لو المهمة `superseded` بالشكل اللي الكتابة دي كانت هتكتبه:
 * نفس المحاولة، سياج زائد واحد، `error_code='superseded'`، كل أعمدة التأجير والموعد والجاهزية
 * فاضية، و`cleanup_due_at` متسجل. القبول بيكتب نفس الصف، فده تأكيد إن المهمة اتقاعدت مش دليل
 * إن النداء ده هو اللي تقاعدها.
 */
async function rereadSuperseded(db: Database, fence: PdfJobFence): Promise<PdfFenceAnswer> {
  return db.withTenant(fence.clinicId, async (tx) => {
    const rows = await tx.execute<{ own: boolean }>(sql`SELECT (j.status='superseded'
        AND j.attempt=${fence.attempt} AND j.fence=${String(fence.fence + 1n)}
        AND j.error_code='superseded'
        AND j.lease_token IS NULL AND j.lease_until IS NULL AND j.deadline_at IS NULL
        AND j.next_attempt_at IS NULL AND j.clinic_slot IS NULL AND j.ready_until IS NULL
        AND j.cleanup_due_at IS NOT NULL) AS own
      FROM invoice_pdf_jobs j WHERE j.clinic_id=${fence.clinicId} AND j.id=${fence.jobId}`);
    return { kind: rows[0]?.own === true ? "own_success" : "lost_lease" };
  });
}
