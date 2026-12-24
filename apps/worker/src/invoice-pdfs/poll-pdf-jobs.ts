import type { Logger } from "@eyadex/observability";

import type { createPdfJobExecution, PdfJobResult } from "./execute-pdf-job.ts";
import { PdfClinicCursor, type PdfCursorResult } from "./pdf-clinic-cursor.ts";
import { PdfLoop, type PdfTickResult, type PdfTimers } from "./pdf-loop.ts";
import { pdfLog, pdfLogFailure } from "./pdf-log.ts";
import {
  PDF_POLL_BUDGET_MS,
  PDF_POLL_BUSY_MS,
  PDF_POLL_IDLE_MS,
  PDF_POLL_MAX_VISITS,
  pdfBackoffMs,
} from "./pdf-schedule-policy.ts";
import type { PdfClinicFinder } from "./ports/pdf-clinic-finder.ts";
import type { PdfJobStore } from "./ports/pdf-job-store.ts";
import type { PdfModelRenderer } from "./ports/pdf-model-renderer.ts";
import { runNextPdfJob } from "./rendering/run-next-pdf-job.ts";

/** اعتمادات استطلاع مهام PDF: الدليل، والمصيّر، والمخزن، والمنفّذ، والمسجّل، والمشرف. */
export interface PdfPollDeps {
  readonly finder: PdfClinicFinder;
  /** نسخة المصيّر الواحدة المشتركة على كل العيادات؛ حالة `retired` بتاعتها بيتقرا بعد كل زيارة. */
  readonly renderer: PdfModelRenderer;
  /** بيتنادى من `runNextPdfJob` بس: الاستطلاع عمره ما بيلتقط مهمة بنفسه. */
  readonly store: Pick<PdfJobStore, "claimNext">;
  /** منفّذ المحاولة الواحدة من `createPdfJobExecution`. */
  readonly execute: ReturnType<typeof createPdfJobExecution>;
  readonly logger: Logger;
  /** ساعة رتيبة بالمللي ثانية: ميزانية اللفّة ومدة المهمة بيتقاسوا عليها. */
  readonly monotonicNow: () => number;
  /** بيتنادى مرة واحدة، بالتزامن ومن غير انتظار، لما الاستطلاع يقف نهائيًا. */
  readonly onRetired: () => void;
  readonly timers?: PdfTimers;
}

/** جواب `runNextPdfJob` لما بيرجع من غير ما يرمي. */
type PdfRunAnswer = "retired" | "busy" | "empty" | "processed";

/**
 * ما صار عليه جسم الزيارة. رمي الالتقاط ورمي التنفيذ مفصولين، لأن كل واحد بيتسجَّل بحدث
 * مختلف: الأول فشل استطلاع، والتاني فشل مهمة.
 */
type PdfExecution =
  | { readonly phase: "none" }
  | { readonly phase: "returned"; readonly result: PdfJobResult; readonly durationMs: number }
  | { readonly phase: "execution threw"; readonly error: unknown; readonly durationMs: number }
  | { readonly phase: "claim threw"; readonly error: unknown };

/** كل اللي الزيارة عرفته، ومعاه حالة تقاعد المصيّر كما اتقرا في الـ `finally`. */
interface PdfVisit {
  readonly execution: PdfExecution;
  readonly answer: PdfRunAnswer | "threw";
  readonly rendererRetired: boolean;
}

const CONTINUE: PdfTickResult = { kind: "continue" };
const STOP: PdfTickResult = { kind: "stop" };

/**
 * بيصنع مستطلع مهام PDF (ADR-0043 §5): حلقة مش شغّالة بتملك مؤشّر عيادات واحد، وبتزور العيادات
 * بترتيب ثابت. اللفّة الواحدة ليها ميزانية زمنية وسقف زيارات، وبتلتقط مهمة واحدة في أحسن
 * الأحوال عبر `runNextPdfJob` بس، فالمصيّر الواحد عمره ما بيتحجز مرّتين.
 *
 * التقاعد واحتواء ملف الـ spool بيوقفوا الاستطلاع نهائيًا وبيبلّغوا المشرف مرة واحدة، من غير
 * ما نتيجة مستند ناجحة تتحوّل لفشل. وقوف الحلقة (`stop()`) بيقطع الشغل بإشارته، والمهمة
 * الملتقطة وقتها بتتسلّم للمنفّذ بنفس الإشارة عشان تتنظّف بنفسها.
 *
 * @param deps الاعتمادات
 * @returns الحلقة قبل تشغيلها؛ `start()` هو اللي بيشغّلها
 */
export function createPdfJobPoller(deps: PdfPollDeps): PdfLoop {
  const { renderer, logger, monotonicNow } = deps;
  const cursor = new PdfClinicCursor(deps.finder);
  // Set once the poller has told the supervisor: a later cause on the same turn never tells it twice.
  let halted = false;
  // Counters of one go around every clinic; they are reset by the wrap alone, not by giving up a turn.
  let workRan = false;
  let failedVisits = 0;
  let succeededVisits = 0;
  // All-failed cycles and page reads in a row. The loop's own failure count resets whenever a turn
  // yields its budget, so a cycle that spans several turns escalates only through this one.
  let consecutiveFailedCycles = 0;

  const elapsedMs = (startedAt: number): number =>
    Math.floor(Math.max(0, monotonicNow() - startedAt));

  async function tick(signal: AbortSignal): Promise<PdfTickResult> {
    const startedAt = monotonicNow();
    for (let visits = 0; visits < PDF_POLL_MAX_VISITS; visits += 1) {
      if (signal.aborted) return STOP;
      // One clinic is always visited; the rest wait for the next turn once the budget is spent.
      if (visits > 0 && monotonicNow() - startedAt >= PDF_POLL_BUDGET_MS) return CONTINUE;
      let position: PdfCursorResult;
      try {
        position = await cursor.next(signal);
      } catch (error) {
        // The cursor keeps its place, so the next turn asks for the same page again.
        if (signal.aborted) return STOP;
        pdfLogFailure(logger, "invoice pdf poll failed", error);
        // A failed page read waits like a failed cycle, on the same growing backoff.
        consecutiveFailedCycles += 1;
        return { kind: "sleep", delayMs: pdfBackoffMs(consecutiveFailedCycles) };
      }
      // A stop that landed while the page was being read claims nothing and counts no wrap.
      if (signal.aborted) return STOP;
      if (position.kind === "wrapped") return concludeCycle();
      const settled = await settleClinic(position.clinicId, signal);
      if (settled !== undefined) return settled;
    }
    return CONTINUE;
  }

  /** زيارة عيادة واحدة، و`undefined` معناها كمّل على العيادة اللي بعدها في نفس الميزانية. */
  async function settleClinic(
    clinicId: string,
    signal: AbortSignal,
  ): Promise<PdfTickResult | undefined> {
    const visit = await visitClinic(clinicId, signal);
    const { execution } = visit;
    // `busy` keeps the clinic for the next turn; every other answer moves past it.
    if (visit.answer !== "busy") cursor.advance();

    if (execution.phase === "claim threw") {
      // A stop cancels its own claim: that rejection is the stop itself and is never reported.
      if (!signal.aborted) {
        pdfLogFailure(logger, "invoice pdf poll failed", execution.error);
      }
      failedVisits += 1;
    } else if (execution.phase === "execution threw") {
      // A stop cancels its own job: that rejection is the stop itself and is never reported.
      if (!signal.aborted) {
        pdfLogFailure(logger, "invoice pdf job failed", execution.error, {
          durationMs: execution.durationMs,
        });
      }
      failedVisits += 1;
    } else if (execution.phase === "returned") {
      logJobResult(execution.result, execution.durationMs);
      workRan = true;
      succeededVisits += 1;
      consecutiveFailedCycles = 0;
      if (execution.result.spoolLeftBehind) {
        // Containment: new work stops, yet a document outcome already decided is not rewritten.
        pdfLog(logger, "invoice pdf spool cleanup failed", { spoolLeftBehind: true });
        halt();
      }
      // Independent of containment: the evidence alert is never suppressed by a spool failure.
      if (execution.result.uploadLeftUnresolved) {
        pdfLog(logger, "invoice pdf evidence alert", { uploadLeftUnresolved: true });
      }
    } else if (visit.answer === "empty") {
      succeededVisits += 1;
      consecutiveFailedCycles = 0;
    }

    // Observed on every path, after a success, a throw or a concurrent stop.
    if (visit.rendererRetired) {
      pdfLog(logger, "invoice pdf renderer retired");
      halt();
    }

    if (halted || signal.aborted) return STOP;
    if (visit.answer === "busy") return { kind: "sleep", delayMs: PDF_POLL_BUSY_MS };
    // One claimed job per turn, failed or not; a failed claim moves on to the next clinic.
    const claimed = execution.phase === "returned" || execution.phase === "execution threw";
    return claimed ? CONTINUE : undefined;
  }

  async function visitClinic(clinicId: string, signal: AbortSignal): Promise<PdfVisit> {
    let execution: PdfExecution = { phase: "none" };
    let answer: PdfRunAnswer | "threw" = "threw";
    let rendererRetired = false;
    try {
      // The only way a job is claimed; the renderer slot lasts through the callback and its cleanup.
      answer = await runNextPdfJob(renderer, deps.store, clinicId, async (job, activeRenderer) => {
        const startedAt = monotonicNow();
        try {
          const result = await deps.execute(job, activeRenderer, signal);
          execution = { phase: "returned", result, durationMs: elapsedMs(startedAt) };
        } catch (error) {
          execution = { phase: "execution threw", error, durationMs: elapsedMs(startedAt) };
          throw error;
        }
      });
    } catch (error) {
      // Thrown before the callback ran: the claim itself is what failed.
      if (execution.phase === "none") execution = { phase: "claim threw", error };
    } finally {
      // The flag outlives the last document, so it is read even when the answer was already known.
      rendererRetired = renderer.retired;
    }
    return { execution, answer, rendererRetired };
  }

  /** سطر نتيجة المهمة: كل قرار نهائي غير الفشل `completed`، والفشل المسجَّل برمزه `failed`. */
  function logJobResult(result: PdfJobResult, durationMs: number): void {
    const flags = {
      durationMs,
      spoolLeftBehind: result.spoolLeftBehind,
      uploadLeftUnresolved: result.uploadLeftUnresolved,
    };
    if (result.outcome === "failed") {
      pdfLog(logger, "invoice pdf job failed", {
        outcome: result.outcome,
        ...flags,
        code: result.code,
        logCode: result.logCode,
        recorded: result.recorded,
      });
      return;
    }
    pdfLog(logger, "invoice pdf job completed", { outcome: result.outcome, ...flags });
  }

  /** نهاية القائمة: بيحسب جواب اللفّة من الدورة اللي خلصت، وبيصفّر عدّادها للدورة الجاية. */
  function concludeCycle(): PdfTickResult {
    const allFailed = failedVisits > 0 && succeededVisits === 0;
    const ran = workRan;
    workRan = false;
    failedVisits = 0;
    succeededVisits = 0;
    // Every visit failed: the database is the suspect. One backoff grows from cycle to cycle,
    // whether a cycle ends inside this turn or across several that only yielded their budget.
    if (allFailed) {
      consecutiveFailedCycles += 1;
      return { kind: "sleep", delayMs: pdfBackoffMs(consecutiveFailedCycles) };
    }
    consecutiveFailedCycles = 0;
    // Work was found in this cycle, so there may be more: go around again at once.
    if (ran) return CONTINUE;
    return { kind: "sleep", delayMs: PDF_POLL_IDLE_MS };
  }

  function halt(): void {
    if (halted) return;
    halted = true;
    try {
      deps.onRetired();
    } catch {
      // The supervisor's own failure is not this loop's to report; the stop stands.
    }
  }

  function onError(error: unknown): void {
    pdfLogFailure(logger, "invoice pdf poll failed", error);
  }

  return new PdfLoop(
    deps.timers === undefined ? { tick, onError } : { tick, onError, timers: deps.timers },
  );
}
