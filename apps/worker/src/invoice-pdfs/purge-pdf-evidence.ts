import type { DispatcherOutbox } from "@eyadex/db";
import type { Logger } from "@eyadex/observability";

import { PdfClinicCursor, type PdfCursorResult } from "./pdf-clinic-cursor.ts";
import { PdfLoop, type PdfTickResult, type PdfTimers } from "./pdf-loop.ts";
import { pdfLog, pdfLogFailure } from "./pdf-log.ts";
import { PDF_PURGE_INTERVAL_MS, pdfBackoffMs } from "./pdf-schedule-policy.ts";
import type { PdfClinicFinder } from "./ports/pdf-clinic-finder.ts";

/** اعتمادات تنقية أدلة PDF: دليل العيادات، ومساحة التنقية الضيقة، والمسجّل، والساعة. */
export interface PdfPurgeDeps {
  readonly finder: PdfClinicFinder;
  /** مستعار من المشرف: الحلقة بتناديه بس، ما بتقفلهوش وما بتناديش `purgeExpired`. */
  readonly outbox: Pick<DispatcherOutbox, "purgeInvoicePdfEvidence">;
  readonly logger: Logger;
  /** ساعة رتيبة بالمللي ثانية: بداية الدورة ومدتها ومواعيد التراجع بيتحسبوا منها. */
  readonly monotonicNow: () => number;
  readonly timers?: PdfTimers;
}

const CONTINUE: PdfTickResult = { kind: "continue" };
const STOP: PdfTickResult = { kind: "stop" };

/**
 * بيصنع منقّي أدلة PDF (ADR-0042): حلقة مستقلة بتملك مؤشّر عيادات خاص بيها، وبتعمل دورة
 * واحدة كل ساعة، وأولها على طول مع `start()`. اللفّة الواحدة بتنادي
 * `purgeInvoicePdfEvidence` لعيادة واحدة بس وبتستنى يحسم.
 *
 * النجاح والفشل الاتنين بيحرّكوا المؤشّر: مفيش إعادة محاولة فورية، حتى بعد `40P01` أو إقرار
 * `COMMIT` ضايع، لأن المسح نفسه آمن يتكرر، فالعيادة بتستناها الدورة اللي بعدها. فشل قراءة
 * الصفحة بيسيب المؤشّر مكانه وبيستنى تراجع متزايد، والدورة — حتى لو كل نداءاتها فشلت —
 * بتحسب ساعتها من بدايتها.
 *
 * وقوف الحلقة (`stop()`) بيستنى النداء اللي في الطيران يرجع ومن غير سطر فشل. الحلقة عمرها
 * ما بتنادي `purgeExpired` وما بتقفل الـ outbox المستعار، وما بتسجّل غير عدد النداءات:
 * عدد الصفوف الممسوحة عمره ما بيوصّل السجل.
 *
 * @param deps الاعتمادات
 * @returns الحلقة قبل تشغيلها؛ `start()` هو اللي بيشغّلها
 */
export function createPdfEvidencePurger(deps: PdfPurgeDeps): PdfLoop {
  const { logger, monotonicNow } = deps;
  const cursor = new PdfClinicCursor(deps.finder);
  // Counters of one go around every clinic, reset by the wrap alone.
  let callsSucceeded = 0;
  let callsFailed = 0;
  /** بداية الدورة الحالية، أو `null` لحد أول عيادة أو لفّة فيها. */
  let cycleStartedAt: number | null = null;
  // Page reads in a row that failed; every clinic or wrap the cursor does answer starts it over.
  let finderFailures = 0;

  async function tick(signal: AbortSignal): Promise<PdfTickResult> {
    if (signal.aborted) return STOP;
    let position: PdfCursorResult;
    try {
      position = await cursor.next(signal);
    } catch (error) {
      // A stop cancels its own page read: that rejection is the stop itself and is never reported.
      if (signal.aborted) return STOP;
      // The cursor keeps its page key and the cycle keeps its start: both resume after the backoff.
      finderFailures += 1;
      pdfLogFailure(logger, "invoice pdf purge failed", error);
      return { kind: "sleep", delayMs: pdfBackoffMs(finderFailures) };
    }
    // A stop that landed while the page was being read starts no call and logs no wrap.
    if (signal.aborted) return STOP;
    finderFailures = 0;
    // The first clinic or wrap of a cycle stamps its start: the hour is counted from there.
    const startedAt = cycleStartedAt ?? monotonicNow();
    cycleStartedAt = startedAt;
    if (position.kind === "wrapped") return conclude(startedAt);

    let failure: unknown;
    let failed = false;
    try {
      await deps.outbox.purgeInvoicePdfEvidence(position.clinicId);
    } catch (error) {
      // The call takes no signal: it always settles first, and only then is it reported or not.
      failed = true;
      failure = error;
    }
    // Past this clinic either way: the purge is safe to repeat, so it waits for the next cycle.
    cursor.advance();
    if (signal.aborted) return STOP;
    if (failed) {
      callsFailed += 1;
      pdfLogFailure(logger, "invoice pdf purge failed", failure);
    } else {
      callsSucceeded += 1;
    }
    return CONTINUE;
  }

  /** نهاية الدورة: سطر الأعداد، وميعاد الدورة الجاية من بداية دي مش من آخرها. */
  function conclude(startedAt: number): PdfTickResult {
    const now = monotonicNow();
    pdfLog(logger, "invoice pdf purge completed", {
      callsSucceeded,
      callsFailed,
      durationMs: Math.floor(Math.max(0, now - startedAt)),
    });
    callsSucceeded = 0;
    callsFailed = 0;
    cycleStartedAt = null;
    // Even a cycle in which every call failed waits its hour: nothing here is retried at once.
    const nextDueAt = startedAt + PDF_PURGE_INTERVAL_MS;
    if (nextDueAt <= now) return CONTINUE;
    return { kind: "sleep", delayMs: Math.max(1, Math.ceil(nextDueAt - now)) };
  }

  function onError(error: unknown): void {
    pdfLogFailure(logger, "invoice pdf purge failed", error);
  }

  return new PdfLoop(
    deps.timers === undefined ? { tick, onError } : { tick, onError, timers: deps.timers },
  );
}
