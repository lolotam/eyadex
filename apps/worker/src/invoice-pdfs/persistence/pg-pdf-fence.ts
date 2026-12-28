import { sql, type Database, type Tx } from "@eyadex/db";

import {
  pdfFailureOutcome,
  type PdfFailureCode,
  type PdfFailureOutcome,
} from "../domain/pdf-job-failure.ts";
import type { PdfFenceAnswer, PdfJobFence } from "../ports/pdf-job-store.ts";

/** إخفاق السياج: الصف المش قفل مش بتاع النداء، مش حي، أو الكتابة المسلّمة رجعت صفر صفوف. */
export class PdfFenceMiss extends Error {}

/** صف المهمة كما اتقرأ بعد قفلها؛ مواعيد التأجير ما بتتغيّر بعدها فهي مرجع كل مقارنة بالساعة. */
export interface FenceRow {
  readonly status: string;
  readonly attempt: number | string;
  readonly retry_count: number | string;
  readonly fence: string;
  readonly lease_token: string | null;
  readonly lease_until: string | null;
  readonly deadline_at: string | null;
  readonly next_attempt_at: string | null;
  readonly updated_at: string;
  readonly clinic_slot: number | null;
  readonly cleanup_due_at: string | null;
  readonly error_code: string | null;
  readonly delay_30_matches: boolean | null;
  readonly delay_120_matches: boolean | null;
}

// #199: the schedule expression (`next_attempt_at`) is evaluated when the UPDATE starts, while
// `invoice_pdf_job_clock` stamps `updated_at` when the row is written, so a genuine retry can only be
// earlier than `updated_at + delay` by the gap between the two. One-sided window: the upper bound stays
// exact, and one second is far below the 90-second tier spacing, so the other tier still misses.
const FENCE_COLUMNS = sql`status,attempt,retry_count,fence,lease_token,lease_until::text,
  deadline_at::text,next_attempt_at::text,updated_at::text,clinic_slot,cleanup_due_at::text,error_code,
  (next_attempt_at<=updated_at+interval '30 seconds'
    AND next_attempt_at>=updated_at+interval '30 seconds'-interval '1 second') AS delay_30_matches,
  (next_attempt_at<=updated_at+interval '120 seconds'
    AND next_attempt_at>=updated_at+interval '120 seconds'-interval '1 second') AS delay_120_matches`;

export async function heartbeatPdfJob(db: Database, fence: PdfJobFence): Promise<PdfFenceAnswer> {
  try {
    return await db.withTenant(fence.clinicId, async (tx) => {
      const current = await lockLiveRow(tx, fence);
      const updated = await tx.execute<{ id: string }>(sql`UPDATE invoice_pdf_jobs
        SET lease_until=LEAST(clock_timestamp()+interval '60 seconds',deadline_at)
        WHERE clinic_id=${fence.clinicId} AND id=${fence.jobId} AND status='running'
          AND attempt=${fence.attempt} AND fence=${String(fence.fence)}
          AND lease_token=${fence.leaseToken}::uuid AND lease_until=${current.lease_until}
          AND deadline_at=${current.deadline_at}
          AND lease_until>clock_timestamp() AND deadline_at>clock_timestamp()
        RETURNING id`);
      if (updated.length !== 1) throw new PdfFenceMiss();
      return { kind: "applied" };
    });
  } catch (error) {
    if (!(error instanceof PdfFenceMiss)) throw error;
    return rereadAfterMiss(db, fence);
  }
}

export async function failPdfJob(
  db: Database,
  fence: PdfJobFence,
  code: PdfFailureCode,
): Promise<PdfFenceAnswer> {
  try {
    return await db.withTenant(fence.clinicId, async (tx) => {
      const current = await lockLiveRow(tx, fence);
      const outcome = pdfFailureOutcome(code, {
        attempt: Number(current.attempt),
        retryCount: Number(current.retry_count),
      });
      const nextAttempt =
        outcome.delaySeconds === null
          ? sql`NULL`
          : sql`clock_timestamp()+(${outcome.delaySeconds}*interval '1 second')`;
      const slot = outcome.status === "retry_wait" ? current.clinic_slot : null;
      const cleanup = outcome.status === "retry_wait" ? sql`NULL` : sql`clock_timestamp()`;
      const updated = await tx.execute<{ id: string }>(sql`UPDATE invoice_pdf_jobs
        SET status=${outcome.status},retry_count=${outcome.retryCount},lease_token=NULL,
          lease_until=NULL,deadline_at=NULL,next_attempt_at=${nextAttempt},clinic_slot=${slot},
          cleanup_due_at=${cleanup},error_code=${code}
        WHERE clinic_id=${fence.clinicId} AND id=${fence.jobId} AND status='running'
          AND attempt=${fence.attempt} AND fence=${String(fence.fence)}
          AND lease_token=${fence.leaseToken}::uuid AND retry_count=${current.retry_count}
          AND lease_until=${current.lease_until} AND deadline_at=${current.deadline_at}
          AND lease_until>clock_timestamp() AND deadline_at>clock_timestamp()
        RETURNING id`);
      if (updated.length !== 1) throw new PdfFenceMiss();
      // #206: only a terminal write releases the slot and can wait on the capacity row; a retry_wait
      // write keeps the slot and cannot wait, so it needs no second clock sample.
      if (outcome.status !== "retry_wait") await assertLeaseCurrent(tx, current);
      return { kind: "applied" };
    });
  } catch (error) {
    if (!(error instanceof PdfFenceMiss)) throw error;
    return rereadAfterMiss(db, fence, code);
  }
}

/**
 * يقفل صف المهمة `FOR UPDATE` ويتأكد من السياج الكامل الحي، لكل كتابة مسلّمة على مهمة شغّالة.
 *
 * `WHERE` بيتفحص قبل ما القفل يتاخد، فلو المعاملة استنّت على قفل تاني ورجع الصف من غير تعديل،
 * PostgreSQL مش بيعيد فحص الشرط ولا بيعيد حساب أي ساعة؛ عشان كده الملكية (المحاولة والسياج
 * ورمز التأجير) بتتقر من الصف اللي رجع بعد القفل، والحيوية (`status` والساعتين) بتتقر في جملة
 * منفصلة بعده. أي حاجة تانية `PdfFenceMiss`.
 *
 * @param tx معاملة العيادة
 * @param fence سياج المحاولة الكامل
 * @returns الصف كما قرأه بعد القفل
 */
export async function lockLiveRow(tx: Tx, fence: PdfJobFence): Promise<FenceRow> {
  const [current] = await tx.execute<FenceRow>(sql`SELECT ${FENCE_COLUMNS} FROM invoice_pdf_jobs
    WHERE clinic_id=${fence.clinicId} AND id=${fence.jobId} FOR UPDATE`);
  if (!current || !sameFence(current, fence)) throw new PdfFenceMiss();
  const [fresh] = await tx.execute<{ live: boolean }>(sql`SELECT (status='running'
    AND lease_until>clock_timestamp() AND deadline_at>clock_timestamp()) AS live
    FROM invoice_pdf_jobs WHERE clinic_id=${fence.clinicId} AND id=${fence.jobId}`);
  if (!fresh?.live) throw new PdfFenceMiss();
  return current;
}

/**
 * يقارن مواعيد التأجير الملتقطة تحت القفل بساعة القاعدة في جملة منفصلة بعد الكتابة (#206).
 *
 * الكتابة النهائية بتفضّي خانة العيادة، ومشغّل القيد بيتستنّى على صف `invoice_pdf_capacity`
 * العالمي؛ القفل بيوقف التغيير مش الوقت، والشرطين في `WHERE` اتقيموا قبل الانتظار، فميعاد
 * التأجير الملتقط هو الدليل الوحيد على الوقت اللي عدى. تأجير أو مهلة فاتت بترمي `PdfFenceMiss`
 * فالمعاملة بترجّع والمهمة تفضل `running` لاستعادة انتهاء التأجير.
 *
 * القيم بتتعدّي عبر `::text::timestamptz` عمدًا: postgres.js بيسلسل النص اللي القاعدة بتلقّاه
 * كـ `timestamptz` بميلي ثانية فقط، فالمقارنة المباشرة بتقصّ الميكروثانية.
 *
 * @param tx معاملة العيادة
 * @param current الصف كما قرأه `lockLiveRow` بعد القفل
 * @throws PdfFenceMiss لو التأجير أو المهلة فاتت، أو مواعيدهما مش موجودة أصلًا
 */
export async function assertLeaseCurrent(
  tx: Tx,
  current: Pick<FenceRow, "lease_until" | "deadline_at">,
): Promise<void> {
  const { lease_until, deadline_at } = current;
  if (lease_until === null || deadline_at === null) throw new PdfFenceMiss();
  const [row] = await tx.execute<{ live: boolean }>(
    sql`SELECT (${lease_until}::text::timestamptz>clock_timestamp()
      AND ${deadline_at}::text::timestamptz>clock_timestamp()) AS live`,
  );
  if (row?.live !== true) throw new PdfFenceMiss();
}

async function rereadAfterMiss(
  db: Database,
  fence: PdfJobFence,
  code?: PdfFailureCode,
): Promise<PdfFenceAnswer> {
  return db.withTenant(fence.clinicId, async (tx) => {
    const [row] = await tx.execute<FenceRow>(sql`SELECT ${FENCE_COLUMNS} FROM invoice_pdf_jobs
      WHERE clinic_id=${fence.clinicId} AND id=${fence.jobId}`);
    if (!row || code === undefined || !sameAttemptFence(row, fence) || row.error_code !== code) {
      return { kind: "lost_lease" };
    }
    const retryCount = Number(row.retry_count);
    const priorCounts = [...new Set([retryCount, retryCount - 1])].filter(
      (count) => count >= 0 && count <= 2,
    );
    const own = priorCounts.some((priorCount) => {
      const outcome = pdfFailureOutcome(code, {
        attempt: Number(row.attempt),
        retryCount: priorCount,
      });
      return matchesOutcome(row, outcome);
    });
    return { kind: own ? "own_success" : "lost_lease" };
  });
}

function sameFence(row: FenceRow, fence: PdfJobFence): boolean {
  return sameAttemptFence(row, fence) && row.lease_token === fence.leaseToken;
}

function sameAttemptFence(row: FenceRow, fence: PdfJobFence): boolean {
  return Number(row.attempt) === fence.attempt && BigInt(row.fence) === fence.fence;
}

function matchesOutcome(row: FenceRow, outcome: PdfFailureOutcome): boolean {
  if (
    row.status !== outcome.status ||
    Number(row.retry_count) !== outcome.retryCount ||
    row.lease_token !== null ||
    row.lease_until !== null ||
    row.deadline_at !== null
  ) {
    return false;
  }
  if (outcome.status === "retry_wait") {
    const delayMatches =
      outcome.delaySeconds === 30
        ? row.delay_30_matches
        : outcome.delaySeconds === 120
          ? row.delay_120_matches
          : false;
    return (
      row.next_attempt_at !== null &&
      delayMatches === true &&
      row.clinic_slot !== null &&
      row.cleanup_due_at === null
    );
  }
  return row.next_attempt_at === null && row.clinic_slot === null && row.cleanup_due_at !== null;
}
