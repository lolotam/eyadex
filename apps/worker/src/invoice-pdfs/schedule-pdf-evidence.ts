import type { Logger } from "@eyadex/observability";

import { PdfCauseError } from "./domain/pdf-artifact.ts";
import {
  concludeEvidenceLaneCycle,
  createPdfEvidenceLane,
  failEvidenceLaneFinder,
  hasScanProgress,
  hasSweepProgress,
  isPdfSweepLane,
  PDF_EVIDENCE_LANES,
  type PdfEvidenceLane,
  type PdfEvidenceLaneCategory,
} from "./pdf-evidence-lane.ts";
import type { PdfCursorResult } from "./pdf-clinic-cursor.ts";
import { PDF_TIMERS, PdfLoop, type PdfTickResult, type PdfTimers } from "./pdf-loop.ts";
import { pdfLog, pdfLogFailure, type PdfLogEvent, type PdfLogFields } from "./pdf-log.ts";
import type { PdfClinicFinder } from "./ports/pdf-clinic-finder.ts";
import type { PdfEvidenceProbeStore } from "./ports/pdf-evidence-probes.ts";
import { PdfProbePass } from "./probe-pdf-evidence.ts";
import { PDF_EVIDENCE_VISIT_MS } from "./pdf-schedule-policy.ts";
import type { PdfEvidenceScan, PdfScanPage, PdfScanReport } from "./scan-pdf-evidence.ts";
import type { PdfEvidenceSweep, PdfSweepPage, PdfSweepReport } from "./sweep-pdf-evidence.ts";

/** اعتمادات مجدول أدلة PDF: الدليل، وزائر المسح، وزائر الفحص، والمسبارات، والمسجّل، والساعتان. */
export interface PdfEvidenceScheduleDeps {
  readonly finder: PdfClinicFinder;
  /** المسح: صفحة واحدة من مرحلة واحدة في كل زيارة. */
  readonly sweep: Pick<PdfEvidenceSweep, "sweepPage">;
  /** الفحص المستقل: صفحة واحدة من قائمة واحدة في كل زيارة. */
  readonly scan: Pick<PdfEvidenceScan, "scanPage">;
  /** مسبارات الشذوذ: القراءتان لكل عيادة، من غير أي كتابة. */
  readonly probes: PdfEvidenceProbeStore;
  readonly logger: Logger;
  /** ساعة رتيبة بالمللي ثانية: مواعيد المسارات ومدة الزيارة بيتقاسوا عليها. */
  readonly monotonicNow: () => number;
  /** ساعة الحائط بالمللي ثانية: عمر أقدم دليل غير مثبت بيتحسب منها. */
  readonly wallNow: () => number;
  readonly timers?: PdfTimers;
}

/** قراءة صفحة واحدة لعيادة واحدة: من زائر المسح أو من زائر الفحص. */
type PdfPageReader = (clinicId: string, signal: AbortSignal) => Promise<PdfSweepPage | PdfScanPage>;

/** زيارة صفحة استقرّت: رجعت بصفحة، أو رفضت بالخطأ ده. */
type PdfPageOutcome =
  | { readonly failed: false; readonly page: PdfSweepPage | PdfScanPage }
  | { readonly failed: true; readonly error: unknown };

/** رسالتا كل عيلة من عائلات المسارات: الفشل والإتمام. */
const LANE_EVENTS = {
  probe: { failed: "invoice pdf probe failed", completed: "invoice pdf probe completed" },
  sweep: { failed: "invoice pdf sweep failed", completed: "invoice pdf sweep completed" },
  scan: { failed: "invoice pdf scan failed", completed: "invoice pdf scan completed" },
} as const;

/** مسار مجدول: المسار نفسه ومعاه زائره ورسالتاه، محسومين مرة واحدة عند البناء. */
interface PdfScheduledLane {
  readonly lane: PdfEvidenceLane;
  /** زيارة عيادة واحدة لغير المسبار؛ المسبار زيارته من غير صفحة فقيمته `null`. */
  readonly read: PdfPageReader | null;
  readonly failed: PdfLogEvent;
  readonly completed: PdfLogEvent;
}

const CONTINUE: PdfTickResult = { kind: "continue" };
const STOP: PdfTickResult = { kind: "stop" };

/** بيبني مسارًا ويحسم له زائره ورسالتاه من اسمه مرة واحدة، فاللفّة ما بتحتاجش تفحص الاسم كل دور. */
function scheduleLane(
  category: PdfEvidenceLaneCategory,
  deps: PdfEvidenceScheduleDeps,
  nowMs: number,
): PdfScheduledLane {
  const lane = createPdfEvidenceLane(category, deps.finder, nowMs);
  if (category === "probe") return { lane, read: null, ...LANE_EVENTS.probe };
  if (isPdfSweepLane(category)) {
    return {
      lane,
      read: (clinicId, signal) => deps.sweep.sweepPage(clinicId, category, signal),
      ...LANE_EVENTS.sweep,
    };
  }
  return {
    lane,
    read: (clinicId, signal) => deps.scan.scanPage(clinicId, category, signal),
    ...LANE_EVENTS.scan,
  };
}

/**
 * بيصنع مجدول أدلة PDF (ADR-0043 §5): حلقة مش شغّالة بتملك عشرة مسارات مستقلة، لكل واحد
 * مؤشّر عيادات ودورة خاصة بيه، وبتناوب عليهم بالترتيب الثابت. اللفّة الواحدة بتاخد دور واحد
 * لعيادة واحدة في مسار واحد: صفحة مسح أو فحص، أو قراءتين مسبار، أو لفّة المؤشّر حوالين
 * نهاية القائمة. المسار المستحق لوقته ما بيتأخرش عن مسار تاني، والمسار الفاشل بيرتاح
 * بتراجع متزايد من غير ما يقفل الباقي.
 *
 * زيارة المسح والفحص ليها سقف زمني بيقطع إشارتها بس: الزيارة نفسها بيتستنى تحسمها قبل ما
 * الحلقة تتحرك، فمفيش زيارة بتفلت في الهوا. المسبار ماشي بإشارة الحلقة مباشرة، ومفيش سقف
 * زمني على قراءته. وقوف الحلقة (`stop()`) بيقطع كل حاجة بإشارته ومن غير سطر فشل.
 *
 * @param deps الاعتمادات
 * @returns الحلقة قبل تشغيلها؛ `start()` هو اللي بيشغّلها
 */
export function createPdfEvidenceScheduler(deps: PdfEvidenceScheduleDeps): PdfLoop {
  const { logger, monotonicNow } = deps;
  const timers = deps.timers ?? PDF_TIMERS;
  const nowMs = monotonicNow();
  const lanes: PdfScheduledLane[] = PDF_EVIDENCE_LANES.map((category) =>
    scheduleLane(category, deps, nowMs),
  );
  const probePass = new PdfProbePass(deps.probes, deps.wallNow);
  /** آخر مسار أخد دوره؛ الدور الجاي بيتدوّر من اللي بعده، فالتناوب بترتيب ثابت. */
  let lastIndex = -1;

  const elapsedMs = (startedAt: number): number =>
    Math.floor(Math.max(0, monotonicNow() - startedAt));

  async function tick(signal: AbortSignal): Promise<PdfTickResult> {
    if (signal.aborted) return STOP;
    const due = dueLane();
    if (due === undefined) return rest();
    const { lane } = due;
    // A cycle starts at its first turn, so the interval is counted from a fixed point.
    if (lane.succeeded === 0 && lane.failed === 0) lane.cycleStartedAt = monotonicNow();
    let position: PdfCursorResult;
    try {
      position = await lane.cursor.next(signal);
    } catch (error) {
      // A stop cancels its own page read: that rejection is the stop itself and is never reported.
      if (signal.aborted) return STOP;
      // The cursor keeps its page key, so the lane asks for the same page again after the backoff.
      failEvidenceLaneFinder(lane, monotonicNow());
      pdfLogFailure(logger, due.failed, error, { category: lane.category });
      return rest();
    }
    // A stop that landed while the page was being read starts no visit and logs no wrap.
    if (signal.aborted) return STOP;
    const { read } = due;
    if (position.kind === "wrapped") conclude(due);
    else if (read === null) await visitProbe(due, position.clinicId, signal);
    else await visitPage(due, read, position.clinicId, signal);
    // A visit cut by the supervisor's stop is neither logged nor counted.
    return signal.aborted ? STOP : rest();
  }

  /** أول مسار مستحق بعد اللي أخد دوره آخرًا؛ البحث بيلُفّ حوالين القائمة من أولها. */
  function dueLane(): PdfScheduledLane | undefined {
    const now = monotonicNow();
    const isDue = (entry: PdfScheduledLane): boolean => entry.lane.dueAt <= now;
    const entry =
      lanes.slice(lastIndex + 1).find(isDue) ?? lanes.slice(0, lastIndex + 1).find(isDue);
    if (entry !== undefined) lastIndex = lanes.indexOf(entry);
    return entry;
  }

  /** بعد أي دور: لفّة تانية لو في مسار مستحق، وإلا انتظار لحد أقرب ميعاد. */
  function rest(): PdfTickResult {
    const now = monotonicNow();
    let minDueAt = Number.POSITIVE_INFINITY;
    for (const { lane } of lanes) {
      // Another lane is waiting for its turn: hand the turn back instead of sleeping past it.
      if (lane.dueAt <= now) return CONTINUE;
      minDueAt = Math.min(minDueAt, lane.dueAt);
    }
    return { kind: "sleep", delayMs: Math.max(1, Math.ceil(minDueAt - now)) };
  }

  /** زيارة صفحة مسح أو فحص واحدة تحت سقف `PDF_EVIDENCE_VISIT_MS`. */
  async function visitPage(
    entry: PdfScheduledLane,
    read: PdfPageReader,
    clinicId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const { lane } = entry;
    const controller = new AbortController();
    const forward = (): void => controller.abort(signal.reason);
    signal.addEventListener("abort", forward, { once: true });
    let timedOut = false;
    const startedAt = monotonicNow();
    const cancelCap = timers.after(PDF_EVIDENCE_VISIT_MS, () => {
      timedOut = true;
      controller.abort(new PdfCauseError("pdf_lease_aborted"));
    });
    let outcome: PdfPageOutcome;
    try {
      outcome = { failed: false, page: await read(clinicId, controller.signal) };
    } catch (error) {
      outcome = { failed: true, error };
    } finally {
      // The cap cuts only the visit's own signal: the visit itself is awaited until it settles.
      cancelCap();
      signal.removeEventListener("abort", forward);
    }
    if (signal.aborted) return;
    lane.cursor.advance();
    const durationMs = elapsedMs(startedAt);
    if (outcome.failed) {
      lane.failed += 1;
      pdfLogFailure(logger, entry.failed, outcome.error, {
        category: lane.category,
        timedOut,
        durationMs,
      });
      return;
    }
    settlePage(entry, outcome.page, durationMs, timedOut);
  }

  /** صفحة رجعت كويس: بتحسب نجاح، وما بتتسجَّلش غير لو قالت حاجة. */
  function settlePage(
    entry: PdfScheduledLane,
    page: PdfSweepPage | PdfScanPage,
    durationMs: number,
    timedOut: boolean,
  ): void {
    const { lane } = entry;
    const { report } = page;
    // Whether the page moved anything is judged by the counts that mean work done at its own visitor.
    const progress = "expired" in report ? hasSweepProgress(report) : hasScanProgress(report);
    lane.succeeded += 1;
    lane.failures = 0;
    // A full page that moved something means more is waiting behind it: go around again at once.
    if (page.more && report.storeFailed === 0 && progress) lane.behind = true;
    // An empty clinic has nothing to say: a line per clinic would only bury the lines that matter.
    if (page.listed < 1 && !Object.values(report).some((count) => count !== 0)) return;
    const fields: PdfLogFields = {
      category: lane.category,
      listed: page.listed,
      more: page.more,
      durationMs,
      ...report,
      ...(timedOut ? { timedOut: true } : {}),
    };
    pdfLog(logger, entry.completed, fields);
    const stuck = page.more && !progress;
    if (report.anomalies > 0 || report.storeFailed > 0 || report.stillPresent > 0 || stuck) {
      pdfLog(logger, "invoice pdf evidence alert", fields);
    }
  }

  /** قراءتين مسبار لعيادة واحدة بإشارة الحلقة نفسها؛ مفيش سطر لكل عيادة، الحصيلة في آخر الدورة. */
  async function visitProbe(
    entry: PdfScheduledLane,
    clinicId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const { lane } = entry;
    try {
      await probePass.visit(clinicId, signal);
    } catch (error) {
      // A stop cancels its own visit: that rejection is the stop itself and is never reported.
      if (signal.aborted) return;
      lane.cursor.advance();
      lane.failed += 1;
      pdfLogFailure(logger, entry.failed, error, { category: lane.category });
      return;
    }
    if (signal.aborted) return;
    lane.cursor.advance();
    lane.succeeded += 1;
    lane.failures = 0;
  }

  /** لفّة المؤشّر في آخر الدورة: حصيلة المسبار بتتسجَّل لو المسار مسبار، وميعاد الجاي من بدايتها. */
  function conclude(entry: PdfScheduledLane): void {
    const { lane } = entry;
    if (entry.read === null) {
      const totals = probePass.finish();
      pdfLog(logger, entry.completed, {
        ...totals,
        category: lane.category,
        durationMs: elapsedMs(lane.cycleStartedAt),
      });
      const { unproven, readyJobWithoutArtifact, inconsistentUploads, clinicsFailed } = totals;
      const dirty =
        unproven > 0 || readyJobWithoutArtifact > 0 || inconsistentUploads > 0 || clinicsFailed > 0;
      if (dirty) {
        pdfLog(logger, "invoice pdf evidence alert", { ...totals, category: lane.category });
      }
    }
    concludeEvidenceLaneCycle(lane, monotonicNow());
  }

  /** خطأ خارج دور أي مسار؛ رمزه الثابت بس هو اللي بيتسجَّل. */
  function onError(error: unknown): void {
    pdfLogFailure(logger, "invoice pdf evidence alert", error);
  }

  return new PdfLoop(
    deps.timers === undefined ? { tick, onError } : { tick, onError, timers: deps.timers },
  );
}
