import type { InvoicePdfStatus } from "@eyadex/contracts/finance-invoice-pdf";
import { ApiError } from "../api-error";
import type { FinanceAccess } from "./mock-finance-access";
import type { StoredInvoice } from "./mock-finance-state";
import {
  pdfGeneration,
  type MockInvoicePdfOptions,
  type MockInvoicePdfOutcome,
} from "./mock-invoice-pdf-access";
import { newId, type MockState } from "./mock-store";

/** A ready file stays openable for 24 hours after it was made, as the ledger's artifact does (ADR-0042). */
const READY_TTL_MS = 24 * 60 * 60 * 1000;
const WINDOW_MS = 60_000;
/** Admission slots: ten live jobs a clinic and a hundred in all (ADR-0044 §4). */
const CLINIC_SLOTS = 10;
const GLOBAL_SLOTS = 100;
/** Private file reads at once per API process; a third is busy (ADR-0044 §4, C2). */
const READ_SLOTS = 2;
/** Per member in a clinic, then per clinic, in one 60-second window (ADR-0044 §4). */
const LIMITS = { request: [10, 100], status: [60, 600], download: [10, 100] } as const;

export type PdfRoute = keyof typeof LIMITS;
/** A job as the status table reads it; `invalid_ready` is a refusal, never a status (ADR-0044 §1). */
type Projection = InvoicePdfStatus["status"] | "invalid_ready";

type Job = {
  id: string;
  clinicId: string;
  version: number;
  revision: string;
  /** The instant, on the injected clock, the work ends: `pending` before it, its outcome from it. */
  readyAt: number;
  outcome: MockInvoicePdfOutcome;
};

/** What the download's first pass keeps of a ready file: its job and the facts that must not move. */
export type PdfCandidate = {
  jobId: string;
  patientId: string;
  branchId: string;
  version: number;
  status: StoredInvoice["status"];
  revision: string;
};

/**
 * The invoice PDF pipeline of the mock. It lives in memory, in the one mock that created it, and nothing
 * of it is ever saved; its clock is the test's. A call sees jobs settle, files expire and limiter windows
 * close only because that clock moved.
 */
export type PdfPipeline = {
  /** Counts one call on a route: the seconds to wait, or null when the call may go on. */
  charge(route: PdfRoute, a: FinanceAccess, now: number): number | null;
  /** The present status of the invoice's current generation (ADR-0044 §4). */
  status(db: MockState, invoice: StoredInvoice, now: number): InvoicePdfStatus;
  /**
   * One explicit request (ADR-0044 §5): a replayed key answers the present status and admits nothing; a
   * new key reuses work that is still current or starts one job, unless no slot is free.
   */
  submit(
    db: MockState,
    a: FinanceAccess,
    invoice: StoredInvoice,
    key: string,
    now: number,
  ): InvoicePdfStatus;
  /** The download's first pass (ADR-0044 §6): the ready file to read, or a typed refusal. */
  open(db: MockState, invoice: StoredInvoice, now: number): PdfCandidate;
  /** The download's second pass (ADR-0044 §6): the invoice and the original job must be as they were. */
  confirm(db: MockState, invoice: StoredInvoice, candidate: PdfCandidate, now: number): void;
  /** One of the read slots; false while both are taken. Every acquire is paired with a release. */
  acquireRead(): boolean;
  releaseRead(): void;
};

const jobKey = (invoice: { clinicId: string; id: string }): string =>
  `${invoice.clinicId}:${invoice.id}`;

/** Waiting work, or a ready file that can still be opened. */
function isLive(job: Job, now: number): boolean {
  if (now < job.readyAt) return true;
  return (job.outcome === "ready" || job.outcome === "corrupt") && now < job.readyAt + READY_TTL_MS;
}

/** The status table (ADR-0044 §4) for the job of the generation that was asked about. */
function project(job: Job | undefined, now: number): Projection {
  if (job === undefined) return "request_required";
  if (now < job.readyAt) return "pending";
  if (job.outcome === "failed" || job.outcome === "cancelled") return job.outcome;
  if (now >= job.readyAt + READY_TTL_MS) return "request_required";
  return job.outcome === "corrupt" ? "invalid_ready" : "ready";
}

/** A status a client may read; a ready job with broken evidence is a refusal instead (ADR-0044 §1). */
function answerOf(projection: Projection): InvoicePdfStatus {
  if (projection === "invalid_ready") throw new ApiError("pdf_render_failed");
  return { status: projection };
}

/** Both `pdf_busy` answers carry the server's fixed two seconds (ADR-0044 §4). */
export const pdfBusy = (): ApiError => new ApiError("pdf_busy", undefined, {}, 2);

export function createPdfPipeline(options: MockInvoicePdfOptions): PdfPipeline {
  /** One job an invoice: an admission supersedes whatever was there before, as `admitPdf` does. */
  const jobs = new Map<string, Job>();
  /** Claimed keys, `clinicId:userId:key` → the invoice they name. Never a status or a job. */
  const keys = new Map<string, string>();
  /** The limiter's counters: `route:dimension:value` → its count and the end of its window. */
  const windows = new Map<string, { count: number; until: number }>();
  let reads = 0;

  /** The invoice's job while it belongs to its current generation; one of an older generation is stale. */
  function current(db: MockState, invoice: StoredInvoice): Job | undefined {
    const job = jobs.get(jobKey(invoice));
    if (job === undefined) return undefined;
    const { version, revision } = pdfGeneration(db, invoice);
    return job.version === version && job.revision === revision ? job : undefined;
  }

  /** A new job for the current generation; true when no slot is free, in which case nothing was written. */
  function admit(db: MockState, invoice: StoredInvoice, now: number): boolean {
    const prior = jobs.get(jobKey(invoice));
    // A ready file can be reused but no longer occupies an admission slot (0077).
    const superseded = prior !== undefined && now < prior.readyAt ? 1 : 0;
    const live = (clinicId?: string): number => {
      let count = 0;
      for (const job of jobs.values()) {
        if (now < job.readyAt && (clinicId === undefined || job.clinicId === clinicId)) count += 1;
      }
      return count;
    };
    // The job this one supersedes gives its slot back; every other live job keeps its own.
    if (live(invoice.clinicId) - superseded >= CLINIC_SLOTS || live() - superseded >= GLOBAL_SLOTS)
      return true;
    const { version, revision } = pdfGeneration(db, invoice);
    jobs.set(jobKey(invoice), {
      id: newId(),
      clinicId: invoice.clinicId,
      version,
      revision,
      readyAt: now + options.readyAfterMs,
      outcome: options.outcome ?? "ready",
    });
    return false;
  }

  function charge(route: PdfRoute, a: FinanceAccess, now: number): number | null {
    const [perMember, perClinic] = LIMITS[route];
    const one = (dimension: string, value: string, max: number): number | null => {
      const key = `${route}:${dimension}:${value}`;
      const open = windows.get(key);
      // A window opens with the first counted call and lasts a minute from it, as the limiter's counter.
      const window =
        open !== undefined && open.until > now ? open : { count: 0, until: now + WINDOW_MS };
      window.count += 1;
      windows.set(key, window);
      return window.count > max ? Math.max(1, Math.ceil((window.until - now) / 1000)) : null;
    };
    // The member is counted first and the clinic only while the member is under its limit, so a limited
    // member never spends the clinic's share.
    return (
      one("member", `${a.clinic.id}:${a.member.userId}`, perMember) ??
      one("clinic", a.clinic.id, perClinic)
    );
  }

  return {
    charge,
    status: (db, invoice, now) => answerOf(project(current(db, invoice), now)),
    submit(db, a, invoice, key, now) {
      const ledgerKey = `${a.clinic.id}:${a.member.userId}:${key}`;
      const claimed = keys.get(ledgerKey);
      if (claimed !== undefined) {
        // The target was authorized first, so this is answered only for an invoice the caller may see.
        if (claimed !== invoice.id) throw new ApiError("idempotency_conflict");
        // A replay admits nothing, after expiry, a failure or a change of the invoice alike.
        return answerOf(project(current(db, invoice), now));
      }
      // Work still current is reused by any key and any member; only its present status is answered.
      const waiting = current(db, invoice);
      if (waiting !== undefined && isLive(waiting, now)) {
        const answer = answerOf(project(waiting, now));
        keys.set(ledgerKey, invoice.id);
        return answer;
      }
      if (admit(db, invoice, now)) throw pdfBusy();
      keys.set(ledgerKey, invoice.id);
      return { status: "pending" };
    },
    open(db, invoice, now) {
      const job = current(db, invoice);
      const projection = project(job, now);
      if (job !== undefined && projection === "ready") {
        return {
          jobId: job.id,
          patientId: invoice.patientId,
          branchId: invoice.branchId,
          version: invoice.version,
          status: invoice.status,
          revision: pdfGeneration(db, invoice).revision,
        };
      }
      // The status word becomes the route's own code (ADR-0044 §4): a failed render and broken evidence
      // are the server's fault; a cancelled, expired or missing file asks for a new request.
      throw new ApiError(
        projection === "pending"
          ? "pdf_pending"
          : projection === "failed" || projection === "invalid_ready"
            ? "pdf_render_failed"
            : "pdf_request_required",
      );
    },
    confirm(db, invoice, candidate, now) {
      // The access was read again before this. Then the invoice, then the original job and no other.
      if (invoice.patientId !== candidate.patientId || invoice.branchId !== candidate.branchId)
        throw new ApiError("not_found");
      if (invoice.version !== candidate.version || invoice.status !== candidate.status)
        throw new ApiError("version_conflict");
      if (pdfGeneration(db, invoice).revision !== candidate.revision)
        throw new ApiError("pdf_request_required");
      const job = jobs.get(jobKey(invoice));
      // Never switched for another job, a valid one included: replaced, superseded or expired all ask
      // for a new request. The job's outcome was fixed when it was admitted, so a file the first pass
      // called ready has only its day left to run out: broken evidence was refused before any byte.
      if (job === undefined || job.id !== candidate.jobId)
        throw new ApiError("pdf_request_required");
      if (project(job, now) !== "ready") throw new ApiError("pdf_request_required");
    },
    acquireRead: () => {
      if (reads >= READ_SLOTS) return false;
      reads += 1;
      return true;
    },
    releaseRead: () => {
      reads -= 1;
    },
  };
}
