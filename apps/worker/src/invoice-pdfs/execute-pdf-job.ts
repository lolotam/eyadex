import { performance } from "node:perf_hooks";

import { invoicePdfModel, type InvoicePdfModel } from "@eyadex/invoice-pdf";
import { SealedFile, type FieldCipher } from "@eyadex/secrets";

import { pdfArtifactByteLength, PdfCauseError, pdfStorageKey } from "./domain/pdf-artifact.ts";
import {
  PDF_HEARTBEAT_INTERVAL_MS,
  PDF_LOGO_GET_MAX_MS,
  PDF_RENDER_ADMISSION_MS,
  pdfJobBudget,
} from "./domain/pdf-job-budget.ts";
import { pdfSealRef } from "./domain/pdf-seal-ref.ts";
import { pdfTrustedRendererRevision } from "./domain/pdf-render-revision.ts";
import {
  planFromError,
  PdfJobAttempt,
  type AppliedPdfUpload,
  type PdfJobPlan,
  type PdfJobResult,
} from "./execute-pdf-job-attempt.ts";
import { preparePdfLogoFor } from "./execute-pdf-job-logo.ts";
import type { PdfArtifactLedger, PdfPublishAnswer } from "./ports/pdf-artifact-ledger.ts";
import type { PdfBlobStore } from "./ports/pdf-blob-store.ts";
import type { PdfClinicEligibility } from "./ports/pdf-clinic-eligibility.ts";
import type { LeasedPdfJob, PdfJobStore } from "./ports/pdf-job-store.ts";
import type { PdfLogoSource } from "./ports/pdf-logo-source.ts";
import type { PdfModelRenderer } from "./ports/pdf-model-renderer.ts";
import type { PdfRenderInputs, PdfRenderSnapshot } from "./ports/pdf-render-inputs.ts";
import { pdfRenderFailure } from "./rendering/pdf-render-failure.ts";

export type { PdfJobResult };

/** اعتمادات تنفيذ محاولة واحدة بعد التأجير؛ ما بيقرأ أي متغير بيئة. */
export interface PdfJobExecutionDeps {
  readonly store: Pick<PdfJobStore, "heartbeat" | "recordFailure" | "supersede">;
  readonly ledger: PdfArtifactLedger;
  readonly eligibility: PdfClinicEligibility;
  readonly inputs: PdfRenderInputs;
  /** بادئة الـ renderer الموثوقة؛ بتتحقق في المصنع. */
  readonly rendererRevision: string;
  readonly logos: PdfLogoSource;
  readonly blobs: PdfBlobStore;
  readonly cipher: FieldCipher;
  /** ساعة رتيبة بالمللي ثانية؛ `performance.now()` لو ناقصة. */
  readonly now?: () => number;
  /** فاصل النبض؛ عدد صحيح آمن موجب. */
  readonly heartbeatMs?: number;
  /** سقف جلب الشعار؛ عدد صحيح آمن موجب لا يزيد على `PDF_LOGO_GET_MAX_MS`. */
  readonly logoGetMaxMs?: number;
}

/** يتحقق من مؤقّت اختياري موجب تحت سقف، ويرجع البديل لو ناقص. */
function optionalBoundedInteger(value: number | undefined, fallback: number, max?: number) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || (max !== undefined && value > max)) {
    throw new TypeError("invalid_pdf_execution_timer");
  }
  return value;
}

/**
 * يبني منفّذ محاولة PDF واحدة. الترتيب: الميزانية والنبض؛ الأهلية قبل أي بيانات قابلة للطباعة؛
 * مدخلات الرسم؛ النموذج؛ الرسم وفق وقت القبول؛ الطول؛ التخصيص؛ الختم؛ فحص الحيوية؛ رفع واحد؛
 * الدليل؛ النشر. القرار النهائي (إلغاء، تقاعد، فشل) بيتكتب من نهاية المحاولة بعد ما النبض
 * يقف والملف يتصرف.
 *
 * @param deps الاعتمادات
 * @returns دالة تنفّذ مهمة مؤجَّرة على مصيّر تحت إشارة توقف المشرف
 * @throws TypeError لو بادئة الـ renderer أو أحد المؤقّتات مش بالشكل المسموح
 */
export function createPdfJobExecution(deps: PdfJobExecutionDeps) {
  const rendererRevision = pdfTrustedRendererRevision(deps.rendererRevision);
  const heartbeatMs = optionalBoundedInteger(deps.heartbeatMs, PDF_HEARTBEAT_INTERVAL_MS);
  const logoGetMaxMs = optionalBoundedInteger(
    deps.logoGetMaxMs,
    PDF_LOGO_GET_MAX_MS,
    PDF_LOGO_GET_MAX_MS,
  );
  const now = deps.now ?? (() => performance.now());

  return async (
    job: LeasedPdfJob,
    renderer: PdfModelRenderer,
    stopping: AbortSignal,
  ): Promise<PdfJobResult> => {
    // A malformed remaining duration is a contract fault: nothing is written without a budget.
    const budget = pdfJobBudget(now(), job.deadlineRemainingMs);
    const attempt = new PdfJobAttempt(deps.store, deps.ledger, job, budget, stopping, heartbeatMs);
    let plan: PdfJobPlan;
    try {
      plan = await runAttempt(attempt, deps, job, renderer, rendererRevision, now, logoGetMaxMs);
    } catch (error) {
      plan = planFromError(error);
    }
    return attempt.finish(plan);
  };
}

async function runAttempt(
  attempt: PdfJobAttempt,
  deps: PdfJobExecutionDeps,
  job: LeasedPdfJob,
  renderer: PdfModelRenderer,
  rendererRevision: string,
  now: () => number,
  logoGetMaxMs: number,
): Promise<PdfJobPlan> {
  // An attempt already stopping writes its terminal failure without reading eligibility.
  attempt.checkLive();
  if ((await deps.eligibility.eligible(job.clinicId)) === "ineligible") return { kind: "cancel" };
  attempt.checkLive();
  const inputs = await deps.inputs.read(
    job.clinicId,
    job.invoiceId,
    job.invoiceVersion,
    job.renderRevision,
  );
  attempt.checkLive();
  if (inputs.kind === "stale") return { kind: "supersede" };
  const { snapshot } = inputs;

  const model = buildModel(snapshot);
  // Not enough work left for a 30 s preparation and execution, a 2 s queue, confirmation and cleanup.
  if (attempt.budget.workMs(now()) < PDF_RENDER_ADMISSION_MS) {
    throw new PdfCauseError("pdf_lease_aborted");
  }
  // Awaited to completion on every path, abort included; a result arriving after a stop is dropped.
  let bytes: Uint8Array;
  try {
    bytes = await renderer.render(
      model,
      preparePdfLogoFor(attempt, deps.logos, job.clinicId, snapshot.logoKey, now, logoGetMaxMs),
    );
  } catch (error) {
    pdfRenderFailure(error);
  }
  attempt.checkLive();
  pdfArtifactByteLength(bytes.byteLength);
  // The budget is rechecked before every external effect: a render that spent the last of the work
  // time opens no allocation, seals no spool, beats no liveness and writes no upload evidence.
  if (attempt.budget.workMs(now()) <= 0) throw new PdfCauseError("pdf_lease_aborted");

  // Sampled before the call, the conservative start of the upload window on the same monotonic
  // clock as the work left, so the allocation's own duration spends the window too.
  const allocatedAtMs = now();
  const allocation = await deps.ledger.allocateUpload(attempt.fence);
  // Only `applied` grants a PUT; any other answer writes nothing to storage and records a store failure.
  if (allocation.kind !== "applied") {
    return { kind: "fail", code: "store_unavailable", logCode: null };
  }
  const upload: AppliedPdfUpload = {
    uploadId: allocation.uploadId,
    storageKey: allocation.storageKey,
    uploadRemainingMs: allocation.uploadRemainingMs,
    allocatedAtMs,
  };
  attempt.holdUpload(upload);
  if (upload.storageKey !== pdfStorageKey(job.clinicId, job.jobId, upload.uploadId)) {
    throw new TypeError("pdf_storage_key_mismatch");
  }
  attempt.checkLive();
  return sealAndPublish(attempt, deps, job, rendererRevision, snapshot, bytes, upload, now);
}

/** Only the print model reaches the renderer: no row, logo key or lease token; any builder fault is invalid_model. */
function buildModel(snapshot: PdfRenderSnapshot): InvoicePdfModel {
  const { invoice, header, patientName } = snapshot;
  try {
    return invoicePdfModel(invoice, header, patientName);
  } catch (error) {
    throw new PdfCauseError("pdf_invalid_model", { cause: error });
  }
}

async function sealAndPublish(
  attempt: PdfJobAttempt,
  deps: PdfJobExecutionDeps,
  job: LeasedPdfJob,
  rendererRevision: string,
  snapshot: PdfRenderSnapshot,
  bytes: Uint8Array,
  upload: AppliedPdfUpload,
  now: () => number,
): Promise<PdfJobPlan> {
  const spool = await SealedFile.create(
    deps.cipher,
    job.clinicId,
    pdfSealRef(job.jobId, upload.uploadId),
  );
  attempt.holdSpool(spool);
  await spool.append(bytes, attempt.signal);
  await spool.finish();
  // Checked again on what was sealed: that is the length the ledger would publish.
  pdfArtifactByteLength(spool.plainLength);
  attempt.checkLive();

  const liveness = await attempt.heartbeat.check();
  if (liveness.kind === "lost_lease") return { kind: "lease_lost" };
  attempt.checkLive();

  // The PUT ends when the earlier of the remaining work and the upload window passes. The window has
  // been running since the allocation, so sealing and the liveness beat spend it too; floored like
  // the budget, because the timeout takes a whole number of milliseconds.
  const atMs = now();
  const windowLeftMs = Math.floor(upload.uploadRemainingMs - (atMs - upload.allocatedAtMs));
  const capMs = Math.min(attempt.budget.workMs(atMs), windowLeftMs);
  if (capMs <= 0) throw new PdfCauseError("pdf_lease_aborted");
  await putWithin(attempt, deps.blobs, upload.storageKey, spool, capMs);
  await markUploadedBestEffort(attempt, deps.ledger, upload.uploadId);
  attempt.checkLive();

  // After a successful PUT the publication is always attempted while the attempt is not stopping:
  // the database clock decides there, never the executor's own.
  const answer = await deps.ledger.publish(
    job,
    upload.uploadId,
    { cipher: deps.cipher, plainLength: spool.plainLength },
    {
      patientId: snapshot.invoice.patientId,
      branchId: snapshot.invoice.branchId,
      rendererRevision,
    },
  );
  return publicationPlan(attempt, answer);
}

/**
 * رفع واحد بإشارة خاصته، بتتوقف برمز ثابت لما الأصغر من الشغل المتبقي ونافذة الرفع يعدي، أو لما
 * المحاولة تقف. السقف إشارة مهلة مستقلة (`AbortSignal.timeout`) على ساعة المخزن الحقيقية بتتولّد
 * مع الطلب وتخلص معاه، فمفيش مؤقّت يتنظّف. المحاولة الواقفة سببها هو اللي بيرجع، وسقف الرفع اللي
 * عدّ سببه هو اللي بيرجع مهما كان اللي المخزن رمى؛ غير كده خطأ الرفع نفسه بيتصنّف بعده.
 */
async function putWithin(
  attempt: PdfJobAttempt,
  blobs: PdfBlobStore,
  key: string,
  spool: SealedFile,
  capMs: number,
): Promise<void> {
  const put = new AbortController();
  const onStop = () => put.abort(new PdfCauseError("pdf_lease_aborted"));
  const cap = AbortSignal.timeout(capMs);
  cap.addEventListener("abort", onStop, { once: true });
  attempt.signal.addEventListener("abort", onStop, { once: true });
  try {
    await blobs.put(key, spool, put.signal);
    attempt.markPutAcked();
  } catch (error) {
    attempt.markPutFailed();
    if (attempt.stopped) throw attempt.signal.reason;
    // The upload's own cap ended the PUT: its fixed reason is the answer whatever the store raised.
    if (cap.aborted) throw put.signal.reason;
    throw error;
  } finally {
    cap.removeEventListener("abort", onStop);
    attempt.signal.removeEventListener("abort", onStop);
  }
}

/** دليل الرفع الناجح؛ جوابه ما بيسمحش بالنشر ولا بيمنعه، بس بيقول هل الصف فضل غير محسوم. */
async function markUploadedBestEffort(
  attempt: PdfJobAttempt,
  ledger: PdfArtifactLedger,
  uploadId: string,
): Promise<void> {
  try {
    const answer = await ledger.markUploaded(attempt.uploadFence, uploadId);
    if (answer.kind === "lost_lease") attempt.markUploadUnresolved();
  } catch {
    attempt.markUploadUnresolved();
  }
}

/** إجابة النشر: `applied` و`own_success` خلص؛ الرفض بيتّبع رسم P4b-3a؛ وضياع التأجير ما بيكتبش. */
function publicationPlan(attempt: PdfJobAttempt, answer: PdfPublishAnswer): PdfJobPlan {
  switch (answer.kind) {
    case "applied":
    case "own_success":
      // The row is provably `published`, so whatever the evidence write answered is moot.
      attempt.markUploadResolved();
      return { kind: "settled", outcome: "published" };
    case "lost_lease":
      return { kind: "lease_lost" };
    case "refused":
      if (answer.reason === "stale") return { kind: "supersede" };
      if (answer.reason === "ineligible") return { kind: "cancel" };
      return { kind: "settled", outcome: "untouched" };
  }
}
