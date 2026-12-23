import { sql, type Database, type IdGenerator, type Tx } from "@eyadex/db";

import { pdfArtifactByteLength } from "../domain/pdf-artifact.ts";
import { pdfPublishDecision, type PdfPublishRefusal } from "../domain/pdf-publish-check.ts";
import { pdfReadyUntil } from "../domain/pdf-publication.ts";
import type {
  PdfPublication,
  PdfPublishAnswer,
  PdfPublishJob,
  PdfPublishSources,
} from "../ports/pdf-artifact-ledger.ts";
import { answerAfterError, answerMiss, type PdfArtifactPayload } from "./pg-pdf-publish-answer.ts";
import { lockPublishSources, readPublishFacts } from "./pg-pdf-publish-sources.ts";

/**
 * إخفاق النشر. `reason` سبب الرفض لما القرار الصافي رفض، و`undefined` لو المهمة مش مملوكة أو
 * التأجير فات أو خطوة من خطوات الكتابة رجعت صفر صفوف.
 */
class PdfPublishMiss extends Error {
  constructor(readonly reason: PdfPublishRefusal | undefined) {
    super("PDF publication missed");
  }
}

/** طلب نشر واحد: هوية التأجير، معرّف المحاولة، ما بيتسجّل مع الأثر، والمصادر زي ما اترسمت. */
export interface PdfPublishRequest {
  readonly job: PdfPublishJob;
  readonly uploadId: string;
  readonly publication: PdfPublication;
  readonly sources: PdfPublishSources;
}

/** مواعيد التأجير كما قُرئت تحت قفل صف المهمة؛ ما بتتغيّر بعده، فهي المرجع لكل مقارنة بالساعة. */
interface LeaseClocks {
  readonly leaseUntil: string;
  readonly deadlineAt: string;
}

/** صف المهمة كما اتقرأ بعد القفل: الهوية الثابتة وأعمدة السياج ومواعيد التأجير. */
interface OwnedJobRow {
  readonly invoice_id: string;
  readonly invoice_version: number | string;
  readonly render_revision: string;
  readonly status: string;
  readonly attempt: number | string;
  readonly fence: string;
  readonly lease_token: string | null;
  readonly lease_until: string | null;
  readonly deadline_at: string | null;
}

/**
 * ينشر أثر PDF لمهمة شغّالة بعد ما يتحقق من العيادة والمصادر: الأثر `ready`، والمحاولة
 * `published`، والمهمة `ready`.
 *
 * خطوات المعاملة بالترتيب: قفل المصادر `FOR SHARE` بترتيب القبول، قفل المهمة والتأكد من الملكية
 * الكاملة، قفل المحاولة — كل الأقفال اللي ممكن تستنّى الأول — وبعدها قراءة الحقائق، عشان أي قيمة
 * أو ساعة تتحسب قبل انتظار قفل تبقى من وقت سبق التغيير. الملكية بتتقر قبل أي حقيقة تتقرأ، فمهمة
 * مش مملوكة `lost_lease` من غير ما أي مصدر يُقرأ. بعدها القرار الصافي (`pdfPublishDecision`) —
 * ورفضه بيرجّع المعاملة كلها من غير كتابة — ثم إدراج الأثر، تحويل المحاولة لـ `published`، وتحويل
 * المهمة لـ `ready` مع `ready_until` = `expires_at` بتاع الأثر وتفريغ أعمدة التأجير. الأثر بيتسجّل
 * قبل ما المحاولة والمهمة يتحركوا، فقيد `invoice_pdf_one_ready` والحراسات هم اللي بيفرضوا إن التلاتة
 * بيتحركوا مع بعض.
 *
 * القفل بيوقف التغيير مش الوقت، فالتأجير والمهلة بيتقارنوا بالساعة تلات مرات (`assertLeaseCurrent`)
 * على المواعيد اللي اتقرت تحت قفل المهمة: بعد القفل نفسه، بعد قفل المحاولة، وبعد الكتابة الأخيرة —
 * اللي ممكن تستنّى على صف السعة العالمي وهي بتفضّي أعمدة التأجير، فالمواعيد الملتقطة هي الدليل
 * الوحيد الباقي. الاشتراك بيتقارن بالساعة بعدها (`assertSubscriptionLive`)، والتأجير قبله عمدًا:
 * تأجير فات بيرد `lost_lease` حتى لو الاشتراك فات كمان، لأن الملكية بتسبق الأهلية.
 *
 * أي خطوة ما ترجّعش صف بترمي `PdfPublishMiss` فالمعاملة كلها بترجع، والرد بيتبني من إعادة قراءة
 * في معاملة جديدة. وأي خطأ تاني بيتميّز بمكانه. خطأ اترفع جوه جسم المعاملة أو قبل ما يبدأ — زي
 * خطأ مهلة البدء لما الـ pool يفضل مشغول — مش ممكن يخفي commit، لأن الـ wrapper بيكتب الـ `COMMIT`
 * بعد ما الجسم يرجع بسلام؛ فبيترمي على طول بنفس الـobject من غير معاملة تانية، عشان ما يضاعفش
 * مدة الانقطاع ولا يغيّر الخطأ الأصلي. الخطأ اللي بيترفع بعد ما الجسم كمّل — قفل الجلسة، الـ
 * `COMMIT` نفسه، أو إقرار ضايع واصل من الـ driver كـ `Error` عادي — هو اللي بيدخل إعادة القراءة:
 * `own_success` لو النشر ظاهر، وإلا نفس الخطأ بيرجع؛ عمره ما بيتحول لـ `lost_lease` أو رفض.
 *
 * @param db قاعدة البيانات
 * @param ids مولّد المعرّفات
 * @param request هوية التأجير ومعرّف المحاولة وما بيتسجّل مع الأثر والمصادر
 * @returns `applied`، أو `own_success` لو الأثر منشور قبل كده بنفس الهوية ونفس الحمولة، أو
 *   `refused` بسبب واحد، أو `lost_lease` في أي حالة تانية
 */
export async function publishPdfArtifact(
  db: Database,
  ids: IdGenerator,
  request: PdfPublishRequest,
): Promise<PdfPublishAnswer> {
  const payload: PdfArtifactPayload = {
    artifactId: ids.newId(),
    cipherKeyVersion: request.publication.cipher.writeVersion,
    byteLength: pdfArtifactByteLength(request.publication.plainLength),
  };
  // The wrapper commits only after the body resolves, so only an error raised past this point can
  // hide a committed publication and needs the reread.
  const progress = { bodyCompleted: false };
  try {
    return await db.withTenant(request.job.clinicId, async (tx) => {
      await lockPublishSources(tx, request.job, request.sources);
      const clocks = await lockOwnedJob(tx, request.job);
      await lockUploadedAttempt(tx, request);
      await assertLeaseCurrent(tx, clocks);
      const facts = await readPublishFacts(tx, request.job, request.sources);
      if (facts === null) throw new PdfPublishMiss(undefined);
      const decision = pdfPublishDecision(facts);
      if (decision !== "publish") throw new PdfPublishMiss(decision);
      const expiresAt = await insertReadyArtifact(tx, request, payload);
      await markAttemptPublished(tx, request);
      await markJobReady(tx, request.job, expiresAt);
      await assertLeaseCurrent(tx, clocks);
      await assertSubscriptionLive(tx, request.job);
      progress.bodyCompleted = true;
      return { kind: "applied" };
    });
  } catch (error) {
    if (error instanceof PdfPublishMiss) return answerMiss(db, request, payload, error.reason);
    if (!progress.bodyCompleted) throw error;
    return answerAfterError(db, request, payload, error);
  }
}

/**
 * يقفل صف المهمة `FOR UPDATE` ويقرأه بعد القفل: الهوية الثابتة (الفاتورة وإصدارها وهوية الرسم)
 * لازم تطابق التأجير، والحالة `running` بنفس المحاولة والسياج ورمز التأجير. الملكية بتتقر قبل أي
 * قرار على المصادر، فمهمة مش مملوكة `lost_lease` مهما كانت العيادة.
 *
 * مواعيد التأجير بتتقرا في نفس الجملة — الصف مقفول فما بتتغيّر بعدها — وبتترجع، لأنها المرجع
 * للمقارنة بالساعة في التلات مواضع: هنا بعد القفل (أول مقارنة، في جملة منفصلة لنفس سبب
 * `lockLiveRow`)، وبعد قفل المحاولة، وبعد الكتابة الأخيرة.
 *
 * @param tx معاملة العيادة
 * @param job هوية التأجير
 * @returns مواعيد التأجير كما قُرئت تحت القفل
 */
async function lockOwnedJob(tx: Tx, job: PdfPublishJob): Promise<LeaseClocks> {
  const [row] = await tx.execute<OwnedJobRow>(sql`SELECT invoice_id::text,invoice_version,
      render_revision,status,attempt,fence::text,lease_token::text,lease_until::text,deadline_at::text
    FROM invoice_pdf_jobs WHERE clinic_id=${job.clinicId} AND id=${job.jobId}::uuid FOR UPDATE`);
  // A running row carries a complete lease (table CHECK); the null checks keep the captured type honest.
  if (
    row === undefined ||
    !ownedBy(row, job) ||
    row.lease_until === null ||
    row.deadline_at === null
  ) {
    throw new PdfPublishMiss(undefined);
  }
  const clocks: LeaseClocks = { leaseUntil: row.lease_until, deadlineAt: row.deadline_at };
  await assertLeaseCurrent(tx, clocks);
  return clocks;
}

function ownedBy(row: OwnedJobRow, job: PdfPublishJob): boolean {
  return (
    row.invoice_id === job.invoiceId &&
    Number(row.invoice_version) === job.invoiceVersion &&
    row.render_revision === job.renderRevision &&
    row.status === "running" &&
    Number(row.attempt) === job.attempt &&
    BigInt(row.fence) === job.fence &&
    row.lease_token === job.leaseToken
  );
}

/**
 * يقارن مواعيد التأجير الملتقطة بالساعة في جملة واحدة، من غير ما يقرأ الصف: القفل بيوقف التغيير
 * مش الوقت، والقيم ثابتة تحت القفل فالساعة هي اللي بيتحرك. بتتنادى بعد كل نقطة المعاملة ممكن
 * تستنّى فيها — بعد قفل المهمة، بعد قفل المحاولة، وبعد الكتابة الأخيرة اللي بتفضّي أعمدة التأجير
 * فالقيم دي هي الدليل الوحيد الباقي. تأجير أو مهلة فاتت بترمي إخفاق من غير سبب، فالرد
 * `lost_lease` مهما كانت العيادة أو المصادر.
 */
async function assertLeaseCurrent(tx: Tx, clocks: LeaseClocks): Promise<void> {
  const [row] = await tx.execute<{ live: boolean }>(
    sql`SELECT (${clocks.leaseUntil}::timestamptz>clock_timestamp()
      AND ${clocks.deadlineAt}::timestamptz>clock_timestamp()) AS live`,
  );
  if (row?.live !== true) throw new PdfPublishMiss(undefined);
}

async function lockUploadedAttempt(tx: Tx, request: PdfPublishRequest): Promise<void> {
  const { job, uploadId } = request;
  const rows = await tx.execute<{ id: string }>(sql`SELECT id FROM invoice_pdf_upload_attempts
    WHERE clinic_id=${job.clinicId} AND id=${uploadId}::uuid AND job_id=${job.jobId}::uuid
      AND attempt=${job.attempt} AND fence=${String(job.fence)} AND state='uploaded'
    FOR UPDATE`);
  if (rows.length !== 1) throw new PdfPublishMiss(undefined);
}

/**
 * `published_at` و`expires_at` اللي هنا بيستوفوا شرط `NOT NULL` بس؛ الحارس
 * `invoice_pdf_artifact_upload_guard` بيكتبهم من ساعة القاعدة، والرجوع هنا هو اللي بيتبني عليه
 * `ready_until` من غير ما القيمة تلف على JavaScript، فمفيش تقريب للميكروثانية.
 */
async function insertReadyArtifact(
  tx: Tx,
  request: PdfPublishRequest,
  payload: PdfArtifactPayload,
): Promise<string> {
  const { job, uploadId } = request;
  const rows = await tx.execute<{ expires_at: string }>(sql`INSERT INTO invoice_pdf_artifacts
    (clinic_id,id,job_id,upload_id,state,cipher_key_version,byte_length,published_at,expires_at)
    VALUES (${job.clinicId},${payload.artifactId}::uuid,${job.jobId}::uuid,${uploadId}::uuid,'ready',
      ${payload.cipherKeyVersion},${payload.byteLength},clock_timestamp(),
      clock_timestamp()+interval '24 hours')
    RETURNING expires_at::text`);
  const row = rows[0];
  if (row === undefined) throw new PdfPublishMiss(undefined);
  return pdfReadyUntil(row.expires_at);
}

async function markAttemptPublished(tx: Tx, request: PdfPublishRequest): Promise<void> {
  const { job, uploadId } = request;
  const rows = await tx.execute<{ id: string }>(sql`UPDATE invoice_pdf_upload_attempts
    SET state='published'
    WHERE clinic_id=${job.clinicId} AND id=${uploadId}::uuid AND job_id=${job.jobId}::uuid
      AND attempt=${job.attempt} AND fence=${String(job.fence)} AND state='uploaded'
    RETURNING id`);
  if (rows.length !== 1) throw new PdfPublishMiss(undefined);
}

/**
 * الكتابة الأخيرة بتكرر السياج الكامل مع رمز التأجير والساعتين: حارس المهمة ما بيفحصش ساعة
 * التأجير على `running → ready`، فالحارس هنا هو الـ adapter. الشرط بيتفحص قبل ما الكتابة تستنّى
 * على صف السعة، فالمقارنة بعدها (`assertLeaseCurrent`) هي اللي بتمسك الوقت اللي عدى في الانتظار.
 */
async function markJobReady(tx: Tx, job: PdfPublishJob, expiresAt: string): Promise<void> {
  const rows = await tx.execute<{ id: string }>(sql`UPDATE invoice_pdf_jobs
    SET status='ready',ready_until=${expiresAt}::timestamptz,clinic_slot=NULL,lease_token=NULL,
      lease_until=NULL,deadline_at=NULL,next_attempt_at=NULL,error_code=NULL,cleanup_due_at=NULL
    WHERE clinic_id=${job.clinicId} AND id=${job.jobId}::uuid AND status='running'
      AND attempt=${job.attempt} AND fence=${String(job.fence)} AND lease_token=${job.leaseToken}::uuid
      AND lease_until>clock_timestamp() AND deadline_at>clock_timestamp()
    RETURNING id`);
  if (rows.length !== 1) throw new PdfPublishMiss(undefined);
}

/**
 * المقارنة الأخيرة قبل الرد: القفل بيوقف التغيير مش الوقت. الحقائق اتقرت والاشتراك ساري، بس
 * الكتابة الأخيرة على المهمة ممكن تستنّى على صف `invoice_pdf_capacity` العالمي عبر مشغّل القيد
 * `invoice_pdf_capacity_change`، وفي الأثناء `expires_at` ممكن يعدي. الحالة والمالية ما بيتغيروش في
 * النافذة دي — المعاملة ماسكة `clinics FOR SHARE` والمنصة بتاخد `clinics FOR UPDATE` قبل ما تلمس
 * `clinic_features` — فالاشتراك ضد الساعة هو اللي ممكن يتغيّر لوحده. مش ساري بيرمي إخفاق بسبب
 * `ineligible`، فالمعاملة كلها بترجع والرد `refused`. التأجير بيتفحص قبلها (`assertLeaseCurrent`)
 * عمدًا: تأجير فات بيرد `lost_lease` حتى لو الاشتراك فات كمان، لأن الملكية بتسبق الأهلية. جملة
 * قراءة مش قفل: القفل على العيادة ماسوك من `lockPublishSources`، والساعة هنا اتحسبت بعد كل انتظار.
 */
async function assertSubscriptionLive(tx: Tx, job: PdfPublishJob): Promise<void> {
  const [row] = await tx.execute<{ live: boolean }>(
    sql`SELECT (expires_at>clock_timestamp()) AS live FROM clinics WHERE id=${job.clinicId}::uuid`,
  );
  if (row?.live !== true) throw new PdfPublishMiss("ineligible");
}
