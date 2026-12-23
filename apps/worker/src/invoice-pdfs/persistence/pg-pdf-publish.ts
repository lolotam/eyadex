import { sql, type Database, type IdGenerator, type Tx } from "@eyadex/db";

import { pdfArtifactByteLength } from "../domain/pdf-artifact.ts";
import { pdfPublishDecision, type PdfPublishRefusal } from "../domain/pdf-publish-check.ts";
import { pdfReadyUntil } from "../domain/pdf-publication.ts";
import type { PdfFenceAnswer } from "../ports/pdf-job-store.ts";
import type {
  PdfPublication,
  PdfPublishAnswer,
  PdfPublishJob,
  PdfPublishSources,
} from "../ports/pdf-artifact-ledger.ts";
import { lockPublishSources, readPublishFacts } from "./pg-pdf-publish-sources.ts";

/**
 * إخفاق النشر. `reason` سبب الرفض لما القرار الصافي رفض، و`undefined` لو المهمة مش مملوكة أو
 * خطوة من خطوات الكتابة رجعت صفر صفوف.
 */
class PdfPublishMiss extends Error {
  constructor(readonly reason: PdfPublishRefusal | undefined) {
    super("PDF publication missed");
  }
}

/** طلب نشر واحد: هوية التأجير، معرّف المحاولة، ما بيتسجّل مع الأثر، والمصادر زي ما اترسمت. */
interface PdfPublishRequest {
  readonly job: PdfPublishJob;
  readonly uploadId: string;
  readonly publication: PdfPublication;
  readonly sources: PdfPublishSources;
}

/** ما الأثر المنشور بيسجّله، محسوب من الـdomain قبل ما المعاملة تفتح. */
interface PdfArtifactPayload {
  readonly artifactId: string;
  readonly cipherKeyVersion: number;
  readonly byteLength: number;
}

/** صف المهمة كما اتقرأ بعد القفل: الهوية الثابتة وأعمدة السياج. */
interface OwnedJobRow {
  readonly invoice_id: string;
  readonly invoice_version: number | string;
  readonly render_revision: string;
  readonly status: string;
  readonly attempt: number | string;
  readonly fence: string;
  readonly lease_token: string | null;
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
 * بيتحركوا مع بعض. آخر خطوة قبل الرد: مقارنة الاشتراك بالساعة تاني (`assertSubscriptionLive`)،
 * لأن القفل بيوقف التغيير مش الوقت.
 *
 * أي خطوة ما ترجّعش صف بترمي `PdfPublishMiss` فالمعاملة كلها بترجع، والرد بيتبني من إعادة قراءة
 * في معاملة جديدة. وأي خطأ تاني من المعاملة — استثناء قاعدة، أو خطأ نقل واصل من الـ driver لأن
 * إقرار `COMMIT` ضايع وبيوصل `Error` عادي — بيتحل بنفس إعادة القراءة: `own_success` لو النشر
 * ظاهر، وإلا نفس الخطأ بيرجع؛ عمره ما بيتحول لـ `lost_lease` أو رفض.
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
  try {
    return await db.withTenant(request.job.clinicId, async (tx) => {
      await lockPublishSources(tx, request.job, request.sources);
      await lockOwnedJob(tx, request.job);
      await lockUploadedAttempt(tx, request);
      const facts = await readPublishFacts(tx, request.job, request.sources);
      if (facts === null) throw new PdfPublishMiss(undefined);
      const decision = pdfPublishDecision(facts);
      if (decision !== "publish") throw new PdfPublishMiss(decision);
      const expiresAt = await insertReadyArtifact(tx, request, payload);
      await markAttemptPublished(tx, request);
      await markJobReady(tx, request.job, expiresAt);
      await assertSubscriptionLive(tx, request.job);
      return { kind: "applied" };
    });
  } catch (error) {
    if (error instanceof PdfPublishMiss) return answerMiss(db, request, payload, error.reason);
    return answerAfterError(db, request, payload, error);
  }
}

/**
 * يقفل صف المهمة `FOR UPDATE` ويقرأه بعد القفل: الهوية الثابتة (الفاتورة وإصدارها وهوية الرسم)
 * لازم تطابق التأجير، والحالة `running` بنفس المحاولة والسياج ورمز التأجير. الحيوية بتتقر في جملة
 * منفصلة بعد القفل لنفس سبب `lockLiveRow`: أي ساعة في جملة القفل اتحسبت قبل انتظار القفل.
 * الملكية بتتقر قبل أي قرار على المصادر، فمهمة مش مملوكة `lost_lease` مهما كانت العيادة.
 */
async function lockOwnedJob(tx: Tx, job: PdfPublishJob): Promise<void> {
  const [row] = await tx.execute<OwnedJobRow>(sql`SELECT invoice_id::text,invoice_version,
      render_revision,status,attempt,fence::text,lease_token::text
    FROM invoice_pdf_jobs WHERE clinic_id=${job.clinicId} AND id=${job.jobId}::uuid FOR UPDATE`);
  if (row === undefined || !ownedBy(row, job)) throw new PdfPublishMiss(undefined);
  const [fresh] = await tx.execute<{ live: boolean }>(sql`SELECT (status='running'
    AND lease_until>clock_timestamp() AND deadline_at>clock_timestamp()) AS live
    FROM invoice_pdf_jobs WHERE clinic_id=${job.clinicId} AND id=${job.jobId}::uuid`);
  if (fresh?.live !== true) throw new PdfPublishMiss(undefined);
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
 * التأجير على `running → ready`، فالحارس هنا هو الـ adapter.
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
 * `ineligible`، فالمعاملة كلها بترجع والرد `refused`. جملة قراءة مش قفل: القفل على العيادة
 * ماسوك من `lockPublishSources`، والساعة هنا اتحسبت بعد كل انتظار.
 */
async function assertSubscriptionLive(tx: Tx, job: PdfPublishJob): Promise<void> {
  const [row] = await tx.execute<{ live: boolean }>(
    sql`SELECT (expires_at>clock_timestamp()) AS live FROM clinics WHERE id=${job.clinicId}::uuid`,
  );
  if (row?.live !== true) throw new PdfPublishMiss("ineligible");
}

/**
 * بعد الإخفاق: إعادة القراءة بتجاوب `own_success` بس لو الحالة المسجّلة هي اللي النداء ده كان
 * هيكتبها — المهمة `ready` بنفس الهوية الكاملة والسياج ومفرّغة من أعمدة التأجير، و`ready_until` هي
 * `expires_at` بتاع الأثر، والمحاولة `published` بنفس السياج، والأثر `ready` لنفس المحاولة وبنفس
 * الحمولة — وده تأكيد تاريخ حتى لو المصادر بقت قديمة أو العيادة مش مؤهلة. غير كده الرد بالسبب
 * اللي الإخفاق حمله، أو `lost_lease` لو ما حملش سبب.
 */
async function answerMiss(
  db: Database,
  request: PdfPublishRequest,
  payload: PdfArtifactPayload,
  reason: PdfPublishRefusal | undefined,
): Promise<PdfPublishAnswer> {
  const again = await rereadPublication(db, request, payload);
  if (again.kind === "own_success") return again;
  return reason === undefined ? { kind: "lost_lease" } : { kind: "refused", reason };
}

/**
 * بعد أي خطأ تاني رمته المعاملة: نفس إعادة القراءة. النشر ظاهر يبقى `own_success`؛ غير كده نفس
 * الـobject بيرجع زي ما هو. الخطأ مش لازم يبقى `DatabaseError`: لما الـ `COMMIT` ينزل وردّه
 * يضيع، الـ driver بيرمي `Error` عادي (`CONNECTION_CLOSED`)، لأن `asDatabaseError` بيبني
 * `DatabaseError` من أعطال القاعدة اللي البلّغت عنها بس. استثناء عمره ما بيتحول لـ `lost_lease` أو
 * رفض، ولو إعادة القراءة نفسها رمت، خطؤها بيوصل زي ما هو.
 */
async function answerAfterError(
  db: Database,
  request: PdfPublishRequest,
  payload: PdfArtifactPayload,
  error: unknown,
): Promise<PdfPublishAnswer> {
  const again = await rereadPublication(db, request, payload);
  if (again.kind === "own_success") return again;
  throw error;
}

/**
 * إعادة القراءة بتجاوب `own_success` للنشر ده بالظبط: الهوية الكاملة — الفاتورة وإصدارها وهوية
 * الرسم، وثابتة بعد القبول، فقيمة تانية معناها إن النداء ده مش بتاع النشر ده — مع السياج،
 * والمحاولة `published`، والأثر `ready` بنفس الحمولة و`ready_until` = `expires_at`. حقائق المصادر
 * الحالية مش هنا عمدًا: إعادة نداء مشروع لنشر اتكتب قبل كده لازم تتأكد حتى لو المصادر اتغيّرت بعده.
 */
async function rereadPublication(
  db: Database,
  request: PdfPublishRequest,
  payload: PdfArtifactPayload,
): Promise<PdfFenceAnswer> {
  const { job, uploadId } = request;
  return db.withTenant(job.clinicId, async (tx) => {
    const rows = await tx.execute<{ own: boolean }>(sql`SELECT (
        j.status='ready' AND j.attempt=${job.attempt} AND j.fence=${String(job.fence)}
        AND j.invoice_id=${job.invoiceId}::uuid AND j.invoice_version=${job.invoiceVersion}
        AND j.render_revision=${job.renderRevision}
        AND j.clinic_slot IS NULL AND j.lease_token IS NULL AND j.lease_until IS NULL
        AND j.deadline_at IS NULL AND j.next_attempt_at IS NULL AND j.error_code IS NULL
        AND j.cleanup_due_at IS NULL AND j.ready_until=a.expires_at
        AND u.state='published' AND u.attempt=${job.attempt} AND u.fence=${String(job.fence)}
        AND a.state='ready'
        AND a.cipher_key_version=${payload.cipherKeyVersion} AND a.byte_length=${payload.byteLength}
      ) AS own
      FROM invoice_pdf_jobs j
      JOIN invoice_pdf_upload_attempts u
        ON u.clinic_id=j.clinic_id AND u.job_id=j.id AND u.id=${uploadId}::uuid
      JOIN invoice_pdf_artifacts a
        ON a.clinic_id=j.clinic_id AND a.job_id=j.id AND a.upload_id=u.id
      WHERE j.clinic_id=${job.clinicId} AND j.id=${job.jobId}::uuid`);
    return { kind: rows[0]?.own === true ? "own_success" : "lost_lease" };
  });
}
