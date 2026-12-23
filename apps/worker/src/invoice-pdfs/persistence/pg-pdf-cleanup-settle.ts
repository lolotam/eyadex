import { sql, type Database, type Tx } from "@eyadex/db";

import {
  isPdfTerminalJobStatus,
  pdfJobMarkerDueAt,
  pdfUploadCleanupDecision,
} from "../domain/pdf-cleanup-decision.ts";
import type { PdfArtifactState, PdfUploadState } from "../domain/pdf-publication.ts";
import type { PdfJobSettle } from "../ports/pdf-cleanup-store.ts";
import { lockPdfJob } from "./pg-pdf-cleanup-locks.ts";

/** صف المهمة بعد قفلها: الحالة والموعد كنص القاعدة. */
interface MarkerClockRow {
  readonly status: string;
  readonly cleanup_due_at: string | null;
  readonly now: string;
  readonly due: boolean | null;
}

/**
 * صف محاولة واحدة كما يقرأه حكم الموعد؛ الأوقات نص القاعدة بميكروثانيته. الختم وحالة الأثر
 * هنا لأن حكم الموعد بيخصم منهم المحاولة اللي الخطوة بتسيبها `inconsistent`؛ للمحاولة أثر
 * واحد على الأكثر بـ `upload_id`، فالربط ما بيكبّرش عدد الصفوف.
 */
interface MarkerUploadRow {
  readonly state: PdfUploadState;
  readonly cleanup_due_at: string | null;
  readonly upload_deadline_at: string;
  readonly stamped: boolean;
  readonly artifact: PdfArtifactState | null;
}

/**
 * يضبط موعد مهمة نهائية وفق `pdfJobMarkerDueAt` في معاملة واحدة.
 *
 * القفل الأول والأخير على صف المهمة. بعده الحقائق بتتقرا في جملة واحدة: الحالة، والموعد
 * المخزّن، وعيّنة واحدة من ساعة القاعدة (`n.t`) اللي بيتم عليها فحص الاستحقاق — لأن
 * `WHERE` بيتفحص قبل ما القفل يتاخد، فالمقارنة بالساعة لازم تيجي بعد الانتظار. المهمة
 * الناقصة أو مش النهائية أو اللي موعدها لسه في المستقبل بتجاوب `gone`.
 *
 * حكم الموعد بيرجع نفس نسخة `Date` اللي اتدّت له (وقت محاولة أو `now`)، فالمُحوّل بيرجّع
 * لنص القاعدة الأصلي بالهوية دي، والموعد بيتكتب بنص القاعدة نفسه `::text::timestamptz`،
 * عشان موعد اتكتب مرة يقارن نفسه بوقت محاولته في زيارة تانية بالميكروثانية. الاستثناء
 * الوحيد وقت إعادة فحص المحاولة `inconsistent`: نسخة جديدة ملهاش نص من القاعدة، فبتتسجّل
 * بصيغة ISO قبل التحويل. الموعد المخزّن بيتقارن بالإجابة في التطبيق بعد ما الاتنين اتقراوا
 * تحت القفل. الكتابة بتحصل بس لو الإجابة اختلفت، وشرطها الحالة والموعد اللي القرار اعتمد
 * عليهم.
 *
 * @param db قاعدة البيانات
 * @param clinicId معرّف العيادة
 * @param jobId معرّف المهمة
 * @returns إجابة التسوية
 * @throws TypeError لو حكم الموعد رجّع وقت مش من اللي اتدّوا له ولا وقت إعادة فحص: خلل ثابت
 */
export async function settlePdfJob(
  db: Database,
  clinicId: string,
  jobId: string,
): Promise<PdfJobSettle> {
  return db.withTenant(clinicId, async (tx) => {
    if (!(await lockPdfJob(tx, clinicId, jobId))) return { kind: "gone" };
    const [job] = await tx.execute<MarkerClockRow>(sql`SELECT j.status, j.cleanup_due_at::text
        AS cleanup_due_at, n.t::text AS now, (j.cleanup_due_at<=n.t) AS due
      FROM invoice_pdf_jobs j, (SELECT clock_timestamp() AS t) n
      WHERE j.clinic_id=${clinicId} AND j.id=${jobId}::uuid`);
    if (
      job === undefined ||
      !isPdfTerminalJobStatus(job.status) ||
      job.cleanup_due_at === null ||
      job.due !== true
    ) {
      return { kind: "gone" };
    }
    const uploads = await tx.execute<MarkerUploadRow>(sql`SELECT u.state,
        u.cleanup_due_at::text AS cleanup_due_at, u.upload_deadline_at::text AS upload_deadline_at,
        (u.writer_stopped_at IS NOT NULL) AS stamped, a.state AS artifact
      FROM invoice_pdf_upload_attempts u
      LEFT JOIN invoice_pdf_artifacts a ON a.clinic_id=u.clinic_id AND a.upload_id=u.id
      WHERE u.clinic_id=${clinicId} AND u.job_id=${jobId}::uuid
      ORDER BY u.attempt`);
    const now = new Date(job.now);
    const texts = new Map<Date, string>([[now, job.now]]);
    const facts = uploads.map((row) => {
      let cleanupDueAt: Date | null = null;
      if (row.cleanup_due_at !== null) {
        cleanupDueAt = new Date(row.cleanup_due_at);
        texts.set(cleanupDueAt, row.cleanup_due_at);
      }
      const uploadDeadlineAt = new Date(row.upload_deadline_at);
      texts.set(uploadDeadlineAt, row.upload_deadline_at);
      return {
        state: row.state,
        cleanupDueAt,
        uploadDeadlineAt,
        inconsistent: stepLeavesInconsistent(row),
      };
    });
    const counts = {
      uploads: uploads.length,
      deleted: uploads.filter((row) => row.state === "deleted").length,
    };
    const dueAt = pdfJobMarkerDueAt(facts, now);
    if (dueAt !== null && !texts.has(dueAt) && facts.some((fact) => fact.inconsistent)) {
      // The backoff is built by the rule, not returned from what it was given, so it has no database
      // text of its own: ISO is exact to the millisecond the rule compares in, and PostgreSQL accepts
      // it as `timestamptz`.
      texts.set(dueAt, dueAt.toISOString());
    }
    const answer = dueAt === null ? null : markerText(texts, dueAt);
    if (answer === job.cleanup_due_at) {
      return { kind: "settled", marker: "unchanged", ...counts };
    }
    await writeMarker(tx, clinicId, jobId, job, answer);
    return { kind: "settled", marker: answer === null ? "cleared" : "moved", ...counts };
  });
}

/**
 * بيقول هل الخطوة المقفولة بتسيب المحاولة `inconsistent` على الحقائق اللي التسوية بتقراها
 * (مهمة نهائية من غير محاولة حية)، عشان حكم الموعد يعرف الصف اللي مفيش زيارة بتغيّره.
 *
 * @param row صف المحاولة كما قُرئ تحت قفل المهمة
 * @returns `true` لو قرار الخطوة `leave` بسبب `inconsistent`
 */
function stepLeavesInconsistent(row: MarkerUploadRow): boolean {
  const decision = pdfUploadCleanupDecision({
    state: row.state,
    writerStopped: row.stamped,
    liveAttempt: false,
    jobTerminal: true,
    artifact: row.artifact,
    // No `inconsistent` answer reads a time: state, stamp and artifact decide those shapes first.
    due: true,
    deadlinePassed: true,
  });
  return decision.kind === "leave" && decision.reason === "inconsistent";
}

function markerText(texts: ReadonlyMap<Date, string>, dueAt: Date): string {
  const text = texts.get(dueAt);
  if (text === undefined) throw new TypeError("pdf_marker_unmapped");
  return text;
}

/**
 * بيكتب الموعد الجديد — أو بيشيله — بشرط الحالة والموعد المخزّن اللي القرار اعتمد عليهم،
 * فمهمة اتغير موعدها من نداء تاني ما بيتكتبش عليها مرتين. ساعة الاحتفاظ (`updated_at`)
 * بتتحرك هنا بس، لأن دي الكتابة الوحيدة اللي بتحصل لما الموعد يختلف فعلًا.
 *
 * @param tx معاملة العيادة
 * @param clinicId معرّف العيادة
 * @param jobId معرّف المهمة
 * @param job الحقائق كما قُرئت تحت القفل
 * @param answer نص الموعد الجديد، أو `null` لشطبه
 * @throws TypeError لو الكتابة رجعت صفر صفوف
 */
async function writeMarker(
  tx: Tx,
  clinicId: string,
  jobId: string,
  job: MarkerClockRow,
  answer: string | null,
): Promise<void> {
  const next = answer === null ? sql`NULL` : sql`${answer}::text::timestamptz`;
  const rows = await tx.execute(sql`UPDATE invoice_pdf_jobs SET cleanup_due_at=${next}
    WHERE clinic_id=${clinicId} AND id=${jobId}::uuid AND status=${job.status}
      AND cleanup_due_at=${job.cleanup_due_at}::text::timestamptz
    RETURNING id`);
  if (rows.length !== 1) throw new TypeError("pdf_cleanup_marker_missed");
}
