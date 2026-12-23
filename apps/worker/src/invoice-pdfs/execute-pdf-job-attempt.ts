import type { SealedFile } from "@eyadex/secrets";

import {
  PdfCauseError,
  pdfFailureFromError,
  type PdfFailureLogCode,
} from "./domain/pdf-artifact.ts";
import type { PdfJobBudget } from "./domain/pdf-job-budget.ts";
import type { PdfFailureCode } from "./domain/pdf-job-failure.ts";
import { PdfJobHeartbeat } from "./pdf-job-heartbeat.ts";
import type { PdfArtifactLedger, PdfUploadFence } from "./ports/pdf-artifact-ledger.ts";
import type { PdfFenceAnswer, PdfJobFence, PdfJobStore } from "./ports/pdf-job-store.ts";

/** ما صار عليه شغل المحاولة؛ `failed` بيحمل كمان الرمز المسجّل وهل الكتابة اتطبّقت. */
export type PdfJobOutcome = "published" | "superseded" | "cancelled" | "lease_lost" | "untouched";

/** نتيجة المحاولة برموز فقط: مفيش معرّف ولا مفتاح ولا نص خطأ فيها. */
export type PdfJobResult =
  | {
      readonly outcome: PdfJobOutcome;
      readonly spoolLeftBehind: boolean;
      readonly uploadLeftUnresolved: boolean;
    }
  | {
      readonly outcome: "failed";
      readonly code: PdfFailureCode;
      readonly logCode: PdfFailureLogCode | null;
      readonly recorded: boolean;
      readonly spoolLeftBehind: boolean;
      readonly uploadLeftUnresolved: boolean;
    };

/**
 * ما جسم المحاولة قرّره. الكتابة النهائية على المهمة ما بتحصلش غير من `finish` بعد ما النبضات
 * تقف وتُصرَّف الملفات، فده وصف للقرار مش تنفيذه.
 */
export type PdfJobPlan =
  | { readonly kind: "settled"; readonly outcome: "published" | "untouched" }
  | { readonly kind: "lease_lost" }
  | { readonly kind: "cancel" }
  | { readonly kind: "supersede" }
  | {
      readonly kind: "fail";
      readonly code: PdfFailureCode;
      readonly logCode: PdfFailureLogCode | null;
    }
  | { readonly kind: "rethrow"; readonly error: unknown };

/**
 * التخصيص الوحيد اللي بيسمح برفع: اللي رجع `applied` بمفتاحه ومتبقي نافذته، والنافذة دي بتعدّ
 * من لحظة أخذ التخصيص على نفس الساعة الرتيبة اللي الشغل بيتقاس بيها.
 */
export interface AppliedPdfUpload {
  readonly uploadId: string;
  readonly storageKey: string;
  readonly uploadRemainingMs: number;
  /** لحظة أخذ التخصيص بالساعة الرتيبة؛ النافذة بتعدّ من هنا مش من لحظة الرفع. */
  readonly allocatedAtMs: number;
}

type PutState = "none" | "failed" | "acked";
type ResultFlags = Pick<PdfJobResult, "spoolLeftBehind" | "uploadLeftUnresolved">;

/**
 * يحوّل خطأ الجسم لقرار: ضياع التأجير ما بيكتبش، وخلل البرمجة (`TypeError` و`RangeError`)
 * بيرجع كما هو بعد التنظيف، وأي حاجة تانية بتتصنّف برمز عام ورمز سجل.
 */
export function planFromError(error: unknown): PdfJobPlan {
  if (error instanceof PdfCauseError && error.pdfCause === "pdf_lease_lost") {
    return { kind: "lease_lost" };
  }
  if (error instanceof TypeError || error instanceof RangeError) {
    return { kind: "rethrow", error };
  }
  const { code, logCode } = pdfFailureFromError(error);
  return { kind: "fail", code, logCode };
}

/** سياج محاولة الرفع من غير رمز التأجير: كتابات الأدلة ما بتعتمدش على حياة المهمة. */
const uploadFenceOf = (fence: PdfJobFence): PdfUploadFence => ({
  clinicId: fence.clinicId,
  jobId: fence.jobId,
  attempt: fence.attempt,
  fence: fence.fence,
});

/**
 * حالة محاولة واحدة وأسلوب إنهائها: متحكّم الشغل، النبض، الملف المشفّر، تخصيص الرفع، وأدلة
 * المحاولة. `finish` هو الترتيب الوحيد للنهاية: وقف النبض وتصريفه، تصريف الملف، كتابة دليل
 * الرفع، ثم الكتابة النهائية المسيّجة على المهمة.
 */
export class PdfJobAttempt {
  readonly controller = new AbortController();
  readonly heartbeat: PdfJobHeartbeat;
  readonly uploadFence: PdfUploadFence;
  readonly #stopping: AbortSignal;
  #spool: SealedFile | undefined;
  #upload: AppliedPdfUpload | undefined;
  #putState: PutState = "none";
  #uploadLeftUnresolved = false;
  #spoolLeftBehind = false;
  readonly #onStop = () => this.controller.abort(new PdfCauseError("pdf_lease_aborted"));

  constructor(
    private readonly store: Pick<PdfJobStore, "heartbeat" | "recordFailure" | "supersede">,
    private readonly ledger: PdfArtifactLedger,
    readonly fence: PdfJobFence,
    readonly budget: PdfJobBudget,
    stopping: AbortSignal,
    heartbeatMs: number,
  ) {
    this.uploadFence = uploadFenceOf(fence);
    // The runner's signal is the supervisor's word: the attempt stops with its own classified reason.
    this.#stopping = stopping;
    stopping.addEventListener("abort", this.#onStop, { once: true });
    if (stopping.aborted) this.#onStop();
    this.heartbeat = new PdfJobHeartbeat(store, fence, this.controller, heartbeatMs);
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get stopped(): boolean {
    return this.controller.signal.aborted;
  }

  /** يرمي سبب توقف المحاولة لو واقفة؛ السبب دايًم خطأ مصنّف برمز ثابت. */
  checkLive(): void {
    if (!this.stopped) return;
    const { reason } = this.controller.signal;
    throw reason instanceof PdfCauseError ? reason : new PdfCauseError("pdf_lease_aborted");
  }

  holdUpload(upload: AppliedPdfUpload): void {
    this.#upload = upload;
  }

  holdSpool(spool: SealedFile): void {
    this.#spool = spool;
  }

  markPutFailed(): void {
    this.#putState = "failed";
  }

  markPutAcked(): void {
    this.#putState = "acked";
  }

  markUploadUnresolved(): void {
    this.#uploadLeftUnresolved = true;
  }

  markUploadResolved(): void {
    this.#uploadLeftUnresolved = false;
  }

  /**
   * ينهي المحاولة بالترتيب الثابت: فصل إشارة المشرف، وقف النبض وتصريف نبضته، تصريف الملف،
   * دليل الرفع، ثم الكتابة النهائية. فشل التصريف أو الدليل علم تشغيلي بيحفظ القرار زي ما هو.
   * ضياع التأجير اللي النبض شافه قبل الكتابة النهائية بيسقط قرار فشل أو إلغاء أو تقاعد لصالح
   * `lease_lost` من غير كتابة على المهمة.
   */
  async finish(plan: PdfJobPlan): Promise<PdfJobResult> {
    this.#stopping.removeEventListener("abort", this.#onStop);
    // The terminal job write starts only after every heartbeat call has settled.
    await this.heartbeat.stop();
    if (this.#spool !== undefined) {
      try {
        await this.#spool.dispose();
      } catch {
        this.#spoolLeftBehind = true;
      }
    }
    await this.#settleUploadEvidence();
    return this.#writeTerminal(plan);
  }

  /**
   * دليل المحاولة على الصف اللي خصّصته بالظبط: رفع اتنادى وما اتأكدش بيسمح بـ `markUnknown` بس،
   * وصفه غير محسوم مهما جواب الكتابة؛ تخصيص وقف قبل أي رفع بيكتب `markUnsent`، وجواب الكتابة
   * هو اللي بيقرر بقاء الصف غير محسوم.
   */
  async #settleUploadEvidence(): Promise<void> {
    const upload = this.#upload;
    if (upload === undefined || this.#putState === "acked") return;
    if (this.#putState === "failed") {
      this.#uploadLeftUnresolved = true;
      await this.#writeEvidence("markUnknown", upload.uploadId);
      return;
    }
    await this.#writeEvidence("markUnsent", upload.uploadId);
  }

  async #writeEvidence(
    kind: "markUnsent" | "markUnknown",
    uploadId: string,
  ): Promise<PdfFenceAnswer | null> {
    try {
      const answer = await this.ledger[kind](this.uploadFence, uploadId);
      if (answer.kind === "lost_lease") this.#uploadLeftUnresolved = true;
      return answer;
    } catch {
      this.#uploadLeftUnresolved = true;
      return null;
    }
  }

  get #flags(): ResultFlags {
    return {
      spoolLeftBehind: this.#spoolLeftBehind,
      uploadLeftUnresolved: this.#uploadLeftUnresolved,
    };
  }

  async #writeTerminal(plan: PdfJobPlan): Promise<PdfJobResult> {
    // The lease the heartbeat lost outranks what the body decided: the fence would refuse these writes
    // anyway, so the attempt ends with no write on the job and is reported as the lost lease it is.
    if (
      this.heartbeat.outcome === "lost_lease" &&
      (plan.kind === "fail" || plan.kind === "cancel" || plan.kind === "supersede")
    ) {
      return { outcome: "lease_lost", ...this.#flags };
    }
    switch (plan.kind) {
      case "settled":
        return { outcome: plan.outcome, ...this.#flags };
      case "lease_lost":
        return { outcome: "lease_lost", ...this.#flags };
      case "rethrow":
        throw plan.error;
      case "fail": {
        // The code stays the attempt's own; a lost lease or a failed write only means nothing was recorded.
        const recorded = await this.#applied(() => this.store.recordFailure(this.fence, plan.code));
        return {
          outcome: "failed",
          code: plan.code,
          logCode: plan.logCode,
          recorded,
          ...this.#flags,
        };
      }
      case "cancel":
        return this.#decide("cancelled", () => this.store.recordFailure(this.fence, "cancelled"));
      case "supersede":
        return this.#decide("superseded", () => this.store.supersede(this.fence));
    }
  }

  /** هل الكتابة المسيّجة اتطبّقت؟ تأجير ضايع أو كتابة رمت الاتنين معناهم لا. */
  async #applied(write: () => Promise<PdfFenceAnswer>): Promise<boolean> {
    try {
      return (await write()).kind !== "lost_lease";
    } catch {
      return false;
    }
  }

  /**
   * تنفيذ قرار بكتابة مسيّجة واحدة: `lost_lease` معناه إن مفيش حاجة اتكتبت، وخطأ الكتابة نفسها
   * بيتسجّل برمزها العام كفشل غير مكتوب.
   */
  async #decide(
    outcome: "cancelled" | "superseded",
    write: () => Promise<PdfFenceAnswer>,
  ): Promise<PdfJobResult> {
    try {
      const answer = await write();
      return answer.kind === "lost_lease"
        ? { outcome: "lease_lost", ...this.#flags }
        : { outcome, ...this.#flags };
    } catch (error) {
      const { code, logCode } = pdfFailureFromError(error);
      return { outcome: "failed", code, logCode, recorded: false, ...this.#flags };
    }
  }
}
