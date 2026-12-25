import { sql, type Tx } from "@eyadex/db";

import type {
  InvoicePdfStateReader,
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
 * Reads the state of one generation in a single statement. Nothing here locks a row: a poll must not
 * queue behind, or block, a payment, an edit or a settings write (ADR-0044 §7).
 */
export class PgInvoicePdfState implements InvoicePdfStateReader {
  async read(tx: Tx, generation: PdfGeneration): Promise<PdfStateFacts> {
    const { clinicId, invoiceId, version, revision } = generation;
    // `c.at` is the database clock, read once for the whole statement and after any wait: every
    // comparison below sees the same instant, so a job is never live by one and expired by another.
    // The CTE is materialized on purpose; a plain subquery here is pulled up, and every comparison
    // would then take a reading of its own. No timestamp, and no fence, leaves SQL, so microseconds
    // and bigints never round-trip through JavaScript. `created_at` orders the history because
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
          AND j.deadline_at IS NULL AND j.next_attempt_at IS NULL) AS job_quiescent
      FROM (c CROSS JOIN invoice_pdf_jobs j)
      LEFT JOIN invoice_pdf_artifacts a
        ON a.clinic_id = ${clinicId} AND a.job_id = j.id AND a.state = 'ready'
      LEFT JOIN invoice_pdf_upload_attempts u
        ON u.clinic_id = ${clinicId} AND u.job_id = j.id AND u.id = a.upload_id
      WHERE j.clinic_id = ${clinicId} AND j.invoice_id = ${invoiceId}
        AND j.invoice_version = ${version} AND j.render_revision = ${revision}
      ORDER BY live DESC, j.created_at DESC, j.id DESC
      LIMIT 1`);
    const row = rows[0];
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
      evidence: row.status === "ready" ? evidenceOf(row) : null,
    };
  }
}
