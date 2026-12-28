import type {
  InvoicePdfOutcome,
  PdfReadyEvidence,
  PdfStateFacts,
} from "../ports/invoice-pdf-state.ts";

/** حالات الشغل الحي المستني؛ الدليل معاها لازم يكون `null`. */
const WAITING: ReadonlySet<string> = new Set(["queued", "running", "retry_wait"]);

/** الحالات النهائية اللي بترجع للعميل زي ما هي (D3). */
const REPORTED: ReadonlySet<string> = new Set(["failed", "cancelled"]);

/** الحالات النهائية اللي معناها «اطلب نسخة جديدة» (D3). */
const REQUEST_AGAIN: ReadonlySet<string> = new Set(["superseded", "expired", "ready"]);

const LIVE_STATUSES: ReadonlySet<string> = new Set([...WAITING, "ready"]);
const TERMINAL_STATUSES: ReadonlySet<string> = new Set([...REPORTED, ...REQUEST_AGAIN]);

/** أعلام الدليل الأحد عشر بالترتيب اللي البوابة بتعرّفهم؛ أي علم ناقص أو زايد بيرفض. */
const EVIDENCE_FLAGS: readonly (keyof PdfReadyEvidence)[] = [
  "artifactReady",
  "uploadPublished",
  "attemptMatches",
  "fenceMatches",
  "writerStopped",
  "keyDeterministic",
  "keyVersionPositive",
  "byteLengthInRange",
  "expiryMirrored",
  "expiryFuture",
  "jobQuiescent",
];

const READY: InvoicePdfOutcome = { status: "ready" };
const PENDING: InvoicePdfOutcome = { status: "pending" };
const REQUEST_REQUIRED: InvoicePdfOutcome = { status: "request_required" };
const INVALID_READY: InvoicePdfOutcome = { status: "invalid_ready" };

/**
 * صف واحد من السجل بشكل متوقع: رقم شغل وحالة من القايمة. شكل غلط بيرجع `undefined` عشان القرار
 * يرفض، مش عشان يفسره.
 *
 * @param value قيمة `live` أو `terminal` زي ما القارئ رجّعها
 * @param statuses الحالات المسموحة للصف ده
 * @returns الصف، أو `null` لو مفيش صف، أو `undefined` لو الشكل مش متوقع
 */
function jobOf(
  value: unknown,
  statuses: ReadonlySet<string>,
): { jobId: string; status: string } | null | undefined {
  if (value === null) return null;
  if (typeof value !== "object") return undefined;
  const { jobId, status } = value as { jobId?: unknown; status?: unknown };
  if (typeof jobId !== "string" || jobId === "") return undefined;
  if (typeof status !== "string" || !statuses.has(status)) return undefined;
  return { jobId, status };
}

/**
 * الدليل كامل: الأعلام الأحد عشر كلهم موجودة وقيمتها `true` بالظبط، ومفيش علم زايد. مفتاح زايد
 * معناه القارئ والقرار اختلفوا، فالجاهزية بتترفض.
 *
 * @param value دليل صف `ready` الحي
 * @returns صح لو الدليل كامل
 */
function evidenceComplete(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const flags = Object.keys(value);
  return (
    flags.length === EVIDENCE_FLAGS.length &&
    EVIDENCE_FLAGS.every((flag) => (value as Record<string, unknown>)[flag] === true)
  );
}

/**
 * بيرشّد حالة الجيل من حقول السجل (جدول حالة P5، أول شرط يطبق): شغل حي مستني = `pending`، وشغل
 * `ready` حي بدليل كامل = `ready`، وغير كده أحدث صف نهائي بيرشّد، ومفيش صف = `request_required`.
 * أي شكل مش متوقع يرفض (`invalid_ready`) ومش بيرجع `pending` أبدًا (ADR-0044 §4).
 *
 * @param facts حقول الجيل زي ما القارئ رجّعها
 * @returns الحالة، أو `invalid_ready` لشغل `ready` بدليل ناقص أو شكل مش متوقع
 */
export function invoicePdfStatus(facts: PdfStateFacts): InvoicePdfOutcome {
  // Read defensively: a value that is not the promised shape is a refusal, never a thrown TypeError.
  if (typeof facts !== "object" || facts === null) return INVALID_READY;
  const live = jobOf(facts.live, LIVE_STATUSES);
  const terminal = jobOf(facts.terminal, TERMINAL_STATUSES);
  if (live === undefined || terminal === undefined) return INVALID_READY;
  if (live !== null) {
    if (live.status !== "ready") return facts.evidence === null ? PENDING : INVALID_READY;
    return evidenceComplete(facts.evidence) ? READY : INVALID_READY;
  }
  if (terminal === null) return facts.evidence === null ? REQUEST_REQUIRED : INVALID_READY;
  if (facts.evidence !== null) return INVALID_READY;
  if (REQUEST_AGAIN.has(terminal.status)) return REQUEST_REQUIRED;
  return { status: terminal.status as "failed" | "cancelled" };
}
