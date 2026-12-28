import type { Persona } from "@eyadex/contracts/session";
import { ApiError, pdfUnavailableError } from "../api-error";
import type { FinanceApi } from "../finance-client";
import { writeClinicAudit } from "./mock-audit";
import type { FinanceAccess } from "./mock-finance-access";
import type { StoredInvoice } from "./mock-finance-state";
import { requireIdempotencyKey } from "./mock-idempotency";
import { renderInvoicePdf } from "./mock-invoice-pdf";
import {
  pause,
  pdfGuard,
  pdfIdOf,
  pdfInvoice,
  recheckPdfAccess,
  refuseIfAborted,
  type MockInvoicePdfOptions,
} from "./mock-invoice-pdf-access";
import {
  createPdfPipeline,
  pdfBusy,
  type PdfPipeline,
  type PdfRoute,
} from "./mock-invoice-pdf-pipeline";
import { strip } from "./mock-invoice-view";
import { getState, persist, type MockState } from "./mock-store";

type PdfPart = Pick<FinanceApi, "pdf" | "requestInvoicePdf" | "invoicePdfStatus">;

/** What a route settles before its wait. */
type Entry = { a: FinanceAccess; invoiceId: string; time: number };

/**
 * The three invoice PDF routes of the mock (ADR-0044). Off unless the test mode is given: then a status
 * or a request answers the `pdf_unavailable` marker and the download is the synchronous render it always
 * was. On, each route is the server's decision in the server's order — the guard, the inputs, the
 * limiter, the invoice under the strongest view scope; then, after its wait, the access and the invoice
 * once more before anything is answered or written.
 */
export function createMockInvoicePdf(options?: MockInvoicePdfOptions | undefined): PdfPart {
  const pipeline = options === undefined ? undefined : createPdfPipeline(options);
  /** The clock of every decision: the test's while the pipeline is on, the device's while it is off. */
  const now = (): number => (options === undefined ? Date.now() : options.now());

  /** The door of every route, in the server's order: the guard, the id, the key, then the limiter. */
  function enter(
    persona: Persona,
    rawId: string,
    signal: AbortSignal | undefined,
    route: PdfRoute,
    key?: string,
  ): Entry {
    refuseIfAborted(signal);
    const time = now();
    const a = pdfGuard(getState(), persona, time);
    // A malformed id is answered before a malformed key, and neither answer names what was sent.
    const invoiceId = pdfIdOf(rawId);
    if (key !== undefined) requireIdempotencyKey(key);
    // Off, no call is counted and no key is claimed (ADR-0044 §2): the limiter belongs to the pipeline.
    if (pipeline !== undefined) {
      const wait = pipeline.charge(route, a, time);
      if (wait !== null) throw new ApiError("rate_limited", undefined, {}, wait);
    }
    return { a, invoiceId, time };
  }

  /** The invoice of the first decision, before the wait. */
  const firstInvoice = (entry: Entry): StoredInvoice =>
    pdfInvoice(getState(), entry.a, entry.invoiceId);

  /** After the wait: a caller that left gets nothing; the access and the invoice are read again. */
  async function afterWait(entry: Entry, signal: AbortSignal | undefined) {
    await pause(signal);
    refuseIfAborted(signal);
    const db = getState();
    const time = now();
    return { db, time, ...recheckPdfAccess(db, entry.a, entry.invoiceId, time) };
  }

  /** One `invoice.pdf_opened` row with null snapshots: the only write, and only with delivered bytes. */
  function auditOpen(db: MockState, a: FinanceAccess, invoice: StoredInvoice, time: number): void {
    writeClinicAudit(
      db,
      {
        clinicId: a.clinic.id,
        actorName: a.actorName,
        action: "invoice.pdf_opened",
        entity: "invoice",
        entityId: invoice.id,
        before: null,
        after: null,
      },
      new Date(time),
    );
    persist();
  }

  /**
   * Off: the server's synchronous open. The file is rendered at once; the access and the invoice are
   * read once more before its one audit row.
   */
  async function openLegacy(
    persona: Persona,
    rawId: string,
    signal: AbortSignal | undefined,
  ): Promise<Blob> {
    const entry = enter(persona, rawId, signal, "download");
    const first = firstInvoice(entry);
    const file = renderInvoicePdf(strip(getState(), first));
    // Copied before the wait: the mock changes its rows in place, so the row itself would read as new.
    const read = { version: first.version, status: first.status };
    const { db, a, invoice, time } = await afterWait(entry, signal);
    // The file is the invoice as it was read: an edit or a void since then is a conflict, never the old file.
    if (invoice.version !== read.version || invoice.status !== read.status)
      throw new ApiError("version_conflict");
    auditOpen(db, a, invoice, time);
    return file;
  }

  /** On: the two-pass download (ADR-0044 §6). */
  async function openReady(
    p: PdfPipeline,
    persona: Persona,
    rawId: string,
    signal: AbortSignal | undefined,
  ): Promise<Blob> {
    const entry = enter(persona, rawId, signal, "download");
    // The first pass classifies without a lock; only a current ready file goes on to a read.
    const candidate = p.open(getState(), firstInvoice(entry), entry.time);
    if (!p.acquireRead()) throw pdfBusy();
    try {
      const { db, a, invoice, time } = await afterWait(entry, signal);
      p.confirm(db, invoice, candidate, time);
      auditOpen(db, a, invoice, time);
      return renderInvoicePdf(strip(db, invoice));
    } finally {
      p.releaseRead();
    }
  }

  return {
    async requestInvoicePdf(persona, rawId, idempotencyKey, signal) {
      const entry = enter(persona, rawId, signal, "request", idempotencyKey);
      // Before anything about the key: an invisible or foreign target never shows that a key was used.
      firstInvoice(entry);
      const { db, a, invoice, time } = await afterWait(entry, signal);
      // Off (ADR-0044 §2): the guard, the inputs and the ordinary visibility ran; then the marker alone.
      if (pipeline === undefined) throw pdfUnavailableError();
      return pipeline.submit(db, a, invoice, idempotencyKey, time);
    },
    async invoicePdfStatus(persona, rawId, signal) {
      const entry = enter(persona, rawId, signal, "status");
      firstInvoice(entry);
      const { db, invoice, time } = await afterWait(entry, signal);
      if (pipeline === undefined) throw pdfUnavailableError();
      return pipeline.status(db, invoice, time);
    },
    pdf: (persona, rawId, signal) =>
      pipeline === undefined
        ? openLegacy(persona, rawId, signal)
        : openReady(pipeline, persona, rawId, signal),
  };
}
