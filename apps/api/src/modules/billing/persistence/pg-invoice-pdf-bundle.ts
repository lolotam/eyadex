import { sql, type Tx } from "@eyadex/db";

import { invoicePdfStatus } from "../domain/invoice-pdf-state.ts";
import type {
  PdfBundle,
  PdfCandidate,
  PdfGeneration,
  PdfReadyEvidence,
  PdfStateFacts,
} from "../ports/invoice-pdf-state.ts";

// The same bound as the ledger's CHECK on invoice_pdf_artifacts.byte_length (0077).
const MAX_PDF_BYTES = 5_242_880;

/** One job row with every evidence comparison already decided by the database. */
interface StateRow {
  job_id: string;
  status: string;
  live: boolean;
  artifact_ready: boolean | null;
  upload_published: boolean | null;
  attempt_matches: boolean | null;
  fence_matches: boolean | null;
  writer_stopped: boolean | null;
  key_deterministic: boolean | null;
  key_version_positive: boolean | null;
  byte_length_in_range: boolean | null;
  expiry_mirrored: boolean | null;
  expiry_future: boolean | null;
  job_quiescent: boolean | null;
  attempt: number;
  fence: string;
  upload_id: string | null;
  artifact_id: string | null;
  storage_key: string | null;
  cipher_key_version: number | null;
  byte_length: number | null;
  expires_at: string | null;
}

/**
 * Reads the state of one generation in a single statement, for the status route and the private download
 * alike. Nothing here locks a row: a poll must not queue behind, or block, a payment, an edit or a
 * settings write (ADR-0044 §7). The statement is shared so the hint and the delivery can never select a
 * job, or judge its evidence, differently.
 *
 * @param tx معاملة العيادة
 * @param generation الجيل المطلوب
 * @returns صف الشغل المختار بحقوله كلها، أو `undefined` لو مفيش صف للجيل ده
 */
export async function readPdfStateRow(
  tx: Tx,
  generation: PdfGeneration,
): Promise<StateRow | undefined> {
  const { clinicId, invoiceId, version, revision } = generation;
  // `c.at` is the database clock, read once for the whole statement and after any wait: every
  // comparison below sees the same instant, so a job is never live by one and expired by another.
  // The CTE is materialized on purpose; a plain subquery here is pulled up, and every comparison
  // would then take a reading of its own. No timestamp, and no fence, leaves SQL as a JS date or a
  // bigint: microseconds and counters travel as text. `created_at` orders the history because
  // cleanup rewrites `updated_at`; the ready artifact is unique per job, so the joins cannot
  // multiply a job row, and the LEFT JOINs keep the job when a child is missing. The clock row
  // comes first inside the parentheses because `module-boundaries.spec.ts` reads every
  // `FROM <name>` or `JOIN <name>` as a relation billing must own, and a CTE is not one.
  const rows = await tx.execute<StateRow>(sql`
      WITH c AS MATERIALIZED (SELECT clock_timestamp() AS at)
      SELECT j.id AS job_id, j.status,
        (j.status IN ('queued','running','retry_wait')
          OR (j.status = 'ready' AND j.ready_until > c.at)) AS live,
        ((SELECT count(*) FROM invoice_pdf_artifacts n
          WHERE n.clinic_id = ${clinicId} AND n.job_id = j.id) = 1
          AND a.state = 'ready') AS artifact_ready,
        u.state = 'published' AS upload_published,
        u.attempt = j.attempt AS attempt_matches,
        u.fence = j.fence AS fence_matches,
        u.writer_stopped_at IS NOT NULL AS writer_stopped,
        u.storage_key = 'clinic/' || ${clinicId}::uuid::text || '/invoice-pdfs/'
          || j.id::text || '/' || u.id::text AS key_deterministic,
        a.cipher_key_version > 0 AS key_version_positive,
        a.byte_length BETWEEN 1 AND ${MAX_PDF_BYTES} AS byte_length_in_range,
        a.expires_at = j.ready_until AS expiry_mirrored,
        a.expires_at > c.at AS expiry_future,
        (j.clinic_slot IS NULL AND j.lease_token IS NULL AND j.lease_until IS NULL
          AND j.deadline_at IS NULL AND j.next_attempt_at IS NULL) AS job_quiescent,
        j.attempt, j.fence::text AS fence, u.id::text AS upload_id, a.id::text AS artifact_id,
        u.storage_key, a.cipher_key_version, a.byte_length::integer AS byte_length,
        to_char(a.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at
      FROM (c CROSS JOIN invoice_pdf_jobs j)
      LEFT JOIN invoice_pdf_artifacts a
        ON a.clinic_id = ${clinicId} AND a.job_id = j.id AND a.state = 'ready'
      LEFT JOIN invoice_pdf_upload_attempts u
        ON u.clinic_id = ${clinicId} AND u.job_id = j.id AND u.id = a.upload_id
      WHERE j.clinic_id = ${clinicId} AND j.invoice_id = ${invoiceId}
        AND j.invoice_version = ${version} AND j.render_revision = ${revision}
      ORDER BY live DESC, j.created_at DESC, j.id DESC
      LIMIT 1`);
  return rows[0];
}

// A child that is missing leaves its flags NULL; only an explicit true counts as evidence.
const evidenceOf = (row: StateRow): PdfReadyEvidence => ({
  artifactReady: row.artifact_ready === true,
  uploadPublished: row.upload_published === true,
  attemptMatches: row.attempt_matches === true,
  fenceMatches: row.fence_matches === true,
  writerStopped: row.writer_stopped === true,
  keyDeterministic: row.key_deterministic === true,
  keyVersionPositive: row.key_version_positive === true,
  byteLengthInRange: row.byte_length_in_range === true,
  expiryMirrored: row.expiry_mirrored === true,
  expiryFuture: row.expiry_future === true,
  jobQuiescent: row.job_quiescent === true,
});

/**
 * The eleven flags of a row as the state domain reads them; `null` for anything but a live ready job.
 *
 * @param row الصف المقروء
 * @returns الدليل، أو `null`
 */
const evidenceRowOf = (row: StateRow): PdfReadyEvidence | null =>
  row.live === true && row.status === "ready" ? evidenceOf(row) : null;

/**
 * حقول الحالة بتاعة صف واحد: الصف الحي الأول، وإلا أحدث صف مش حي، والدليل لشغل `ready` حي بس.
 *
 * @param row الصف المقروء، أو `undefined` لو مفيش
 * @returns حقول الحالة
 */
export function factsOf(row: StateRow | undefined): PdfStateFacts {
  if (row === undefined) return { live: null, terminal: null, evidence: null };
  const job = { jobId: row.job_id, status: row.status };
  if (row.live !== true) {
    return {
      live: null,
      terminal: job as NonNullable<PdfStateFacts["terminal"]>,
      evidence: null,
    };
  }
  return {
    live: job as NonNullable<PdfStateFacts["live"]>,
    terminal: null,
    evidence: evidenceRowOf(row),
  };
}

/**
 * حزمة الشغل المقروء: بترجع لشغل `ready` حي بدليل كامل بس، ومن نفس الصف اللي حكم بالدليل، وإلا
 * `null`. الطول المحوّل لعدد صحيح محدود، والـ `fence` نص عشري، والموعد نص UTC بدقة الميكروثانية.
 *
 * @param row الصف المقروء، أو `undefined` لو مفيش
 * @returns الحزمة، أو `null`
 */
export function bundleOf(row: StateRow | undefined): PdfBundle | null {
  // One classifier for the eleven flags (ADR-0044 §3): the bundle exists only for what the state domain
  // itself calls ready, so the reader and the decision can never judge a job differently.
  if (row === undefined || invoicePdfStatus(factsOf(row)).status !== "ready") return null;
  const { upload_id: uploadId, artifact_id: artifactId, storage_key: storageKey } = row;
  const {
    cipher_key_version: cipherKeyVersion,
    byte_length: byteLength,
    expires_at: expiresAt,
  } = row;
  if (
    uploadId === null ||
    artifactId === null ||
    storageKey === null ||
    cipherKeyVersion === null ||
    byteLength === null ||
    expiresAt === null
  ) {
    return null;
  }
  return {
    jobId: row.job_id,
    attempt: row.attempt,
    fence: row.fence,
    uploadId,
    artifactId,
    storageKey,
    cipherKeyVersion,
    byteLength,
    expiresAt,
  };
}

/**
 * بيقفل صفوف الحزمة الأصلية بالترتيب (`FOR SHARE`): الشغل، ثم محاولة الرفع، ثم الأثر. كل جملة
 * بقفل صف واحد بمفتاحه، ومعرّفات الحزمة الأصلية مربوطة في كل شرط، ومفيش قفل مدموج ولا `SKIP
 * LOCKED`. أول صف ناقص بيوقف القفل وبرجّع `false`؛ الحالة والوقت بيتحكموا بعدها من قراءة تانية.
 *
 * @param tx معاملة العيادة
 * @param candidate المرشّح الأصلي
 * @returns صح لو التلاتة اتقفلوا، و`false` لو أي صف فيهم مش موجود
 */
export async function lockPdfBundle(tx: Tx, candidate: PdfCandidate): Promise<boolean> {
  const { clinicId, invoiceId, version, revision, jobId, uploadId, artifactId } = candidate;
  const [job] = await tx.execute<{ id: string }>(sql`
    SELECT id FROM invoice_pdf_jobs
    WHERE clinic_id = ${clinicId} AND id = ${jobId} AND invoice_id = ${invoiceId}
      AND invoice_version = ${version} AND render_revision = ${revision}
    FOR SHARE`);
  if (job === undefined) return false;
  const [upload] = await tx.execute<{ id: string }>(sql`
    SELECT id FROM invoice_pdf_upload_attempts
    WHERE clinic_id = ${clinicId} AND job_id = ${jobId} AND id = ${uploadId}
    FOR SHARE`);
  if (upload === undefined) return false;
  const [artifact] = await tx.execute<{ id: string }>(sql`
    SELECT id FROM invoice_pdf_artifacts
    WHERE clinic_id = ${clinicId} AND job_id = ${jobId} AND upload_id = ${uploadId}
      AND id = ${artifactId}
    FOR SHARE`);
  return artifact !== undefined;
}

/**
 * بيتأكد إن الحزمة لسه حية: الشغل والأثر بمعرّفاتهم بالظبط، الاتنين `ready`، وموعديهم بيساووا موعد
 * المرشّح الأصلي ولسه أكبر من ساعة قاعدة البيانات في نفس اللحظة. الموعد بيتقارن في SQL كموعد،
 * مش كنص ولا بتاريخ JavaScript.
 *
 * @param tx معاملة العيادة
 * @param candidate المرشّح الأصلي
 * @returns صح لو الحزمة لسه حية وموعدها في المستقبل
 */
export async function pdfBundleStillLive(tx: Tx, candidate: PdfCandidate): Promise<boolean> {
  const { clinicId, invoiceId, version, revision, jobId, uploadId, artifactId, expiresAt } =
    candidate;
  // The clock is materialized for the same reason as in the state read: one reading for the statement.
  const [row] = await tx.execute<{ live: boolean }>(sql`
    WITH c AS MATERIALIZED (SELECT clock_timestamp() AS at)
    SELECT (j.status = 'ready' AND a.state = 'ready'
      AND j.ready_until = ${expiresAt}::timestamptz
      AND a.expires_at = ${expiresAt}::timestamptz
      AND a.expires_at > c.at) AS live
    FROM (c CROSS JOIN invoice_pdf_jobs j)
    JOIN invoice_pdf_artifacts a
      ON a.clinic_id = ${clinicId} AND a.job_id = j.id AND a.upload_id = ${uploadId}
        AND a.id = ${artifactId}
    WHERE j.clinic_id = ${clinicId} AND j.id = ${jobId} AND j.invoice_id = ${invoiceId}
      AND j.invoice_version = ${version} AND j.render_revision = ${revision}`);
  return row?.live === true;
}
