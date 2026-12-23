import { DatabaseError, sql, type Database, type IdGenerator, type Tx } from "@eyadex/db";

import { pdfStorageKey } from "../domain/pdf-artifact.ts";
import type { PdfUploadState } from "../domain/pdf-publication.ts";
import type { PdfFenceAnswer, PdfJobFence } from "../ports/pdf-job-store.ts";
import type {
  PdfUploadAllocation,
  PdfUploadAllocationAnswer,
  PdfUploadFence,
  ReusablePdfUploadState,
} from "../ports/pdf-artifact-ledger.ts";

class PdfUploadMiss extends Error {}

/** الحالة اللي كتابة الدليل بتوصل الصف لها؛ `unsent` و`unknown` الاتنين بيخلّوا الصف `unknown`. */
type UploadTarget = "uploaded" | "unknown" | "unsent";

const TARGET_STATE: Readonly<Record<UploadTarget, PdfUploadState>> = {
  uploaded: "uploaded",
  unknown: "unknown",
  unsent: "unknown",
};

interface UploadRow {
  readonly id: string;
  readonly attempt: number | string;
  readonly fence: string;
  readonly state: PdfUploadState;
  readonly storage_key: string;
  readonly upload_deadline_at: string;
  readonly writer_stopped_at: string | null;
  readonly window_open: boolean;
  readonly upload_remaining_ms: string;
}

const UPLOAD_COLUMNS = sql`id,attempt,fence::text,state,storage_key,upload_deadline_at::text,
  writer_stopped_at::text,(upload_deadline_at>clock_timestamp()) AS window_open,
  GREATEST(0,floor(extract(epoch FROM (upload_deadline_at-clock_timestamp()))*1000))::bigint
    AS upload_remaining_ms`;

/**
 * الحالة اللي تخلّي المحاولة صالحة للتخصيص المتكرر: `allocated` ونافذتها لسه مفتوحة، أو `uploaded`
 * أو `published` حتى لو النافذة قفلت. أي حالة تانية — `unknown` أو تنظيف أو حذف — معناها إن
 * المحاولة دي خلصت.
 */
function reusableState(row: UploadRow): ReusablePdfUploadState | undefined {
  if (row.state === "uploaded" || row.state === "published") return row.state;
  if (row.state === "allocated" && row.window_open) return "allocated";
  return undefined;
}

export async function allocatePdfUpload(
  db: Database,
  ids: IdGenerator,
  fence: PdfJobFence,
): Promise<PdfUploadAllocationAnswer> {
  try {
    return await db.withTenant(fence.clinicId, async (tx) => {
      const existing = await readAttemptRow(tx, fence);
      if (existing !== undefined) return answerFromRow(existing, fence);
      const uploadId = ids.newId();
      const storageKey = pdfStorageKey(fence.clinicId, fence.jobId, uploadId);
      const inserted = await tx.execute<UploadRow>(sql`INSERT INTO invoice_pdf_upload_attempts
        (clinic_id,id,job_id,attempt,fence,state,storage_key,upload_deadline_at,created_at,updated_at)
        SELECT j.clinic_id,${uploadId}::uuid,j.id,j.attempt,j.fence,'allocated',
          ${storageKey},
          LEAST(j.lease_until,j.deadline_at),clock_timestamp(),clock_timestamp()
        FROM invoice_pdf_jobs j
        WHERE j.clinic_id=${fence.clinicId} AND j.id=${fence.jobId}::uuid AND j.status='running'
          AND j.attempt=${fence.attempt} AND j.fence=${String(fence.fence)}
          AND j.lease_token=${fence.leaseToken}::uuid
          AND j.lease_until>clock_timestamp() AND j.deadline_at>clock_timestamp()
          AND LEAST(j.lease_until,j.deadline_at)>clock_timestamp()
        FOR UPDATE
        RETURNING ${UPLOAD_COLUMNS}`);
      const row = inserted[0];
      if (!row?.window_open) throw new PdfUploadMiss();
      return {
        ...toAllocation(row),
        kind: "applied",
        state: "allocated",
        storageKey: row.storage_key,
      };
    });
  } catch (error) {
    if (!isUploadMiss(error)) throw error;
    return rereadAllocation(db, fence);
  }
}

export function markPdfUploaded(
  db: Database,
  fence: PdfUploadFence,
  uploadId: string,
): Promise<PdfFenceAnswer> {
  return advanceUploadState(db, fence, uploadId, "uploaded");
}

export function markPdfUnknown(
  db: Database,
  fence: PdfUploadFence,
  uploadId: string,
): Promise<PdfFenceAnswer> {
  return advanceUploadState(db, fence, uploadId, "unknown");
}

export function markPdfUnsent(
  db: Database,
  fence: PdfUploadFence,
  uploadId: string,
): Promise<PdfFenceAnswer> {
  return advanceUploadState(db, fence, uploadId, "unsent");
}

/**
 * الكتابة بتختم `writer_stopped_at` بس لما عندها دليل إيجابي إن الكاتب وقف: الـ PUT الواحد اللي
 * خلص (`uploaded`)، أو التخصيص اللي اتوقف قبل أي طلب (`unsent`). نتيجة `PUT` مش واضحة (`unknown`)
 * مش بتثبت حاجة عن الكاتب، فالعمود بيفضل فاضي. ده المصدر الوحيد للقاعدة: الكتابة وإعادة القراءة
 * الاتنين بيقراوه، فمش ممكن يختلفوا.
 */
const WRITER_STOPPED: Readonly<Record<UploadTarget, boolean>> = {
  uploaded: true,
  unknown: false,
  unsent: true,
};

/** الأدلة اللي الكتابة بتكتبها مع الحالة؛ `markUploaded` بس هي اللي مش بتحط موعد تنظيف. */
function evidenceStamps(target: UploadTarget) {
  if (!WRITER_STOPPED[target]) return sql`cleanup_due_at=clock_timestamp()`;
  return target === "unsent"
    ? sql`writer_stopped_at=clock_timestamp(),cleanup_due_at=clock_timestamp()`
    : sql`writer_stopped_at=clock_timestamp()`;
}

/**
 * الكتابة مشروطة على الحالة `allocated` والسياج من غير رمز التأجير وبلا أي نظر لحياة المهمة:
 * الدليل لازم يتحط حتى لو المهمة اتقاعدت والتأجير اتشال والـ PUT كان في الطيران.
 */
async function advanceUploadState(
  db: Database,
  fence: PdfUploadFence,
  uploadId: string,
  target: UploadTarget,
): Promise<PdfFenceAnswer> {
  try {
    return await db.withTenant(fence.clinicId, async (tx) => {
      const updated = await tx.execute<{ id: string }>(sql`UPDATE invoice_pdf_upload_attempts
        SET state=${TARGET_STATE[target]},${evidenceStamps(target)}
        WHERE clinic_id=${fence.clinicId} AND id=${uploadId}::uuid AND job_id=${fence.jobId}::uuid
          AND attempt=${fence.attempt} AND fence=${String(fence.fence)} AND state='allocated'
        RETURNING id`);
      if (updated.length !== 1) throw new PdfUploadMiss();
      return { kind: "applied" };
    });
  } catch (error) {
    if (!(error instanceof PdfUploadMiss)) throw error;
    return rereadState(db, fence, uploadId, target);
  }
}

async function readAttemptRow(tx: Tx, fence: PdfJobFence): Promise<UploadRow | undefined> {
  // Serialize with admission and publication. Read the clock after any wait on the job.
  await tx.execute(sql`SELECT id FROM invoice_pdf_jobs
    WHERE clinic_id=${fence.clinicId} AND id=${fence.jobId}::uuid FOR UPDATE`);
  const rows = await tx.execute<UploadRow>(sql`SELECT u.id,u.attempt,u.fence::text,u.state,
      u.storage_key,u.upload_deadline_at::text,u.writer_stopped_at::text,
      GREATEST(0,floor(extract(epoch FROM (u.upload_deadline_at-clock_timestamp()))*1000))::bigint
        AS upload_remaining_ms,
      (u.upload_deadline_at>clock_timestamp() AND j.status='running'
        AND j.attempt=u.attempt AND j.fence=u.fence AND j.lease_token=${fence.leaseToken}::uuid
        AND j.lease_until>clock_timestamp() AND j.deadline_at>clock_timestamp()) AS window_open
    FROM invoice_pdf_upload_attempts u
    JOIN invoice_pdf_jobs j ON j.clinic_id=u.clinic_id AND j.id=u.job_id
    WHERE u.clinic_id=${fence.clinicId} AND u.job_id=${fence.jobId}::uuid
      AND u.attempt=${fence.attempt}`);
  return rows[0];
}

async function rereadAllocation(
  db: Database,
  fence: PdfJobFence,
): Promise<PdfUploadAllocationAnswer> {
  return db.withTenant(fence.clinicId, async (tx) => {
    const row = await readAttemptRow(tx, fence);
    return row === undefined ? { kind: "lost_lease" } : answerFromRow(row, fence);
  });
}

/**
 * إعادة القراءة بتجاوب `own_success` بس للصف اللي الكتابة نفسها كانت هتنتجه، مش أي صف بنفس
 * المحاولة والسياج: الحالة المطلوبة، و`writer_stopped_at` بالظبط زي ما `WRITER_STOPPED` بتقوله —
 * مختم لـ `markUploaded` و`markUnsent`، وفاضي لـ `markUnknown`. بكده صف `unknown` بختم من
 * `markUnsent` مش بتاع `markUnknown` والعكس، وصف `uploaded` من غير ختم مش بتاع `markUploaded`.
 * `cleanup_due_at` مش جزء من الشرط عمدًا: صف `uploaded` ممكن ياخد موعد تنظيف بعدين لما مهمته
 * تموت، وده مش بيغيّر مين كتب الحالة. أي حاجة تانية `lost_lease`.
 */
async function rereadState(
  db: Database,
  fence: PdfUploadFence,
  uploadId: string,
  target: UploadTarget,
): Promise<PdfFenceAnswer> {
  return db.withTenant(fence.clinicId, async (tx) => {
    const [row] = await tx.execute<UploadRow>(sql`SELECT ${UPLOAD_COLUMNS}
      FROM invoice_pdf_upload_attempts
      WHERE clinic_id=${fence.clinicId} AND id=${uploadId}::uuid AND job_id=${fence.jobId}::uuid`);
    const own =
      row !== undefined &&
      row.state === TARGET_STATE[target] &&
      Number(row.attempt) === fence.attempt &&
      BigInt(row.fence) === fence.fence &&
      (row.writer_stopped_at !== null) === WRITER_STOPPED[target];
    return { kind: own ? "own_success" : "lost_lease" };
  });
}

function answerFromRow(row: UploadRow, fence: PdfJobFence): PdfUploadAllocationAnswer {
  if (Number(row.attempt) !== fence.attempt || BigInt(row.fence) !== fence.fence) {
    return { kind: "lost_lease" };
  }
  const state = reusableState(row);
  return state === undefined
    ? { kind: "lost_lease" }
    : { kind: "own_success", ...toAllocation(row), state };
}

function toAllocation(row: UploadRow): Omit<PdfUploadAllocation, "state"> {
  return {
    uploadId: row.id,
    uploadDeadlineAt: new Date(row.upload_deadline_at),
    uploadRemainingMs: Number(row.upload_remaining_ms),
  };
}

/**
 * الإخفاق مش بس صفر صفوف: قيد التفرّد بيترفع `23505` من أي قيد من قيود التفرّد التلاتة، والحارس
 * `invoice_pdf_upload_guard` بيرمي `P0001` لما النافذة تقفل بين ساعة الجملة وساعة قراءته. الاتنين
 * بيتعاملوا كإخفاق: المعاملة بترجع، والرد بيتبني من الصف الموجود.
 */
function isUploadMiss(error: unknown): boolean {
  if (error instanceof PdfUploadMiss) return true;
  if (!(error instanceof DatabaseError)) return false;
  return error.code === "23505" || error.code === "P0001";
}
