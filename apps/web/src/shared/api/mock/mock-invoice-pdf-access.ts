import { NO_FEATURES } from "@eyadex/contracts/clinics";
import { idSchema } from "@eyadex/contracts/common";
import type { Persona } from "@eyadex/contracts/session";
import { ApiError } from "../api-error";
import {
  financeAccessOf,
  guardFinance,
  holdsView,
  pdfSeesInvoice,
  type FinanceAccess,
} from "./mock-finance-access";
import { clinicFinanceOf, financeState, mockLogos, type StoredInvoice } from "./mock-finance-state";
import { delay, type MockState } from "./mock-store";

/** What a requested file ends as once its time comes; `corrupt` is a ready job whose evidence is broken. */
export type MockInvoicePdfOutcome = "ready" | "failed" | "cancelled" | "corrupt";

/**
 * Only tests opt into the pipeline. Their clock controls every decision, including file expiry
 * and rate limits, without changing the default off state of the preview.
 */
export type MockInvoicePdfOptions = {
  /** The clock of every PDF decision (job time, expiry, the limiter's windows), in milliseconds. */
  now: () => number;
  /** How long a requested file stays `pending`, in milliseconds on that clock. */
  readyAfterMs: number;
  /** What a requested file ends as once that time has passed; `ready` when left out. */
  outcome?: MockInvoicePdfOutcome | undefined;
};

/** What makes a rendered file current (ADR-0044 §4): the invoice's version and its display revision. */
export type PdfGeneration = { version: number; revision: string };

/** As the API's `idOf`: a malformed id is an unknown record; a valid one is read in lowercase. */
export function pdfIdOf(raw: string): string {
  const parsed = idSchema.safeParse(raw);
  if (!parsed.success) throw new ApiError("not_found");
  return parsed.data.toLowerCase();
}

/** The front door of the three PDF routes: the finance guard, then a `view:invoices` key in any scope. */
export function pdfGuard(db: MockState, persona: Persona, now: number): FinanceAccess {
  const a = guardFinance(db, persona, now);
  if (!holdsView(a)) throw new ApiError("forbidden");
  return a;
}

/** The invoice a PDF route names under the server's reach rule; unknown or out of reach is not_found. */
export function pdfInvoice(db: MockState, a: FinanceAccess, invoiceId: string): StoredInvoice {
  const invoice = financeState(db).invoices.find(
    (i) => i.id === invoiceId && i.clinicId === a.clinic.id,
  );
  if (!invoice || !pdfSeesInvoice(db, a, invoice)) throw new ApiError("not_found");
  return invoice;
}

// Blob contents do not participate in JSON serialization. Track replacements without retaining bytes.
const logoIds = new WeakMap<Blob, number>();
let nextLogoId = 0;
function logoRevision(clinicId: string): number | null {
  const logo = mockLogos.get(clinicId);
  if (!logo) return null;
  const id = logoIds.get(logo) ?? ++nextLogoId;
  logoIds.set(logo, id);
  return id;
}

/**
 * The generation a job of this invoice belongs to. On the server the display revision counts the clinic,
 * the branch and the patient; here the same facts are read from the mock state, so a renamed patient,
 * branch or clinic, an edit or a void all leave the earlier file stale.
 */
export function pdfGeneration(db: MockState, invoice: StoredInvoice): PdfGeneration {
  const { clinicId } = invoice;
  const patient = db.patients.find((p) => p.clinicId === clinicId && p.id === invoice.patientId);
  const branch = db.branches.find((b) => b.clinicId === clinicId && b.id === invoice.branchId);
  const clinic = db.clinics.find((c) => c.id === clinicId);
  // A missing source is an unknown invoice, never a file built from what is left.
  if (!patient || !branch || !clinic) throw new ApiError("not_found");
  const finance = clinicFinanceOf(db, clinicId);
  return {
    version: invoice.version,
    revision: JSON.stringify([
      invoice.status,
      patient.fullName,
      branch.nameAr,
      branch.nameEn,
      branch.address,
      branch.phone,
      clinic.nameAr,
      clinic.nameEn,
      clinic.timezone,
      finance.commercialRegNo,
      finance.hasLogo,
      logoRevision(clinicId),
    ]),
  };
}

/**
 * Step 5 of the plan (ADR-0044 §3, §8), read again after a wait and in the server's order: the same
 * active membership, the subscription, the finance module, the active role with a view key, then the
 * invoice against the reach just read. A change made during the wait answers with its own code, and the
 * call's provisional outcome is discarded.
 */
export function recheckPdfAccess(
  db: MockState,
  first: FinanceAccess,
  invoiceId: string,
  now: number,
): { a: FinanceAccess; invoice: StoredInvoice } {
  // Read by user, as the server's access reader does: the membership must still be the same one.
  const member = db.members.find(
    (m) => m.clinicId === first.clinic.id && m.userId === first.member.userId,
  );
  if (!member || member.status !== "active" || member.id !== first.member.id)
    throw new ApiError("account_disabled");
  const clinic = db.clinics.find((c) => c.id === first.clinic.id);
  if (!clinic) throw new ApiError("not_found");
  // Judged on the call's own clock, and blocked from the expiry instant itself (ADR-0044 §5).
  if (clinic.status === "suspended" || Date.parse(clinic.expiresAt) <= now)
    throw new ApiError("subscription_blocked");
  if (!(db.features[clinic.id] ?? NO_FEATURES).finance) throw new ApiError("module_disabled");
  const role = db.roles.find((r) => r.clinicId === clinic.id && r.id === member.roleId);
  if (!role) throw new ApiError("forbidden");
  const a = financeAccessOf(db, { clinic, member, role });
  if (!holdsView(a)) throw new ApiError("forbidden");
  return { a, invoice: pdfInvoice(db, a, invoiceId) };
}

/** A call whose signal is already aborted does nothing: it ends with the signal's reason. */
export function refuseIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason;
}

/**
 * The call's wait, which stands for the server's reads and locks. A caller that aborts ends the call
 * at once with the signal's reason; whatever follows runs on state read again.
 */
export function pause(signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) return delay();
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const stop = (): void => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    delay().then(
      () => {
        signal.removeEventListener("abort", stop);
        resolve();
      },
      (error: unknown) => {
        signal.removeEventListener("abort", stop);
        reject(error);
      },
    );
  });
}
