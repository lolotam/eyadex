import type { DispatcherOutbox } from "@eyadex/db";
import type { Logger } from "@eyadex/observability";

import type { PdfLoop, PdfTimers } from "./pdf-loop.ts";
import { createPdfJobPoller } from "./poll-pdf-jobs.ts";
import { createPdfEvidencePurger } from "./purge-pdf-evidence.ts";
import { readPdfRuntimeConfig } from "./pdf-runtime-config.ts";
import {
  openPdfRuntimeResources,
  type PdfRuntimeResourceDeps,
  type PdfRuntimeResources,
} from "./pdf-runtime-resources.ts";
import { createPdfEvidenceScheduler } from "./schedule-pdf-evidence.ts";

/**
 * اعتمادات تشغيل PDF الفواتير. المفتاح والإعدادات بيتقرا من `env` قبل أي حاجة، والمقابض
 * المستعارة (`platform` و`outbox`) عمرها ما بتتقفل من هنا.
 */
export type InvoicePdfRuntimeDeps = Omit<PdfRuntimeResourceDeps, "config" | "outbox"> & {
  /** بيئة العامل: المفتاح وإعدادات المخزنين وحلقة المفاتيح. */
  readonly env: NodeJS.ProcessEnv;
  /** outbox الـ dispatcher المستعار: `ping` وقت الإقلاع وتنقية الأدلة في الحلقة، ومش بيتقفل من هنا. */
  readonly outbox: Pick<DispatcherOutbox, "ping" | "purgeInvoicePdfEvidence">;
  readonly logger: Logger;
  /** ساعة الحائط بالميلي ثانية لأعمار أدلة المسح. */
  readonly wallNow: () => number;
  /** مبلّغ المشرف؛ بيتنادى مرة واحدة، بالتزامن، لما التشغيل يتقاعد. */
  readonly onRetired: () => void;
  readonly timers?: PdfTimers;
  /** نقطة حقن للاختبارات؛ الفتّاح الحقيقي هو `openPdfRuntimeResources`. */
  readonly openResources?: typeof openPdfRuntimeResources;
};

/**
 * تشغيل PDF الفواتير كما بيشوفه العامل (ADR-0043 §5): بيفتح ويتحقق من غير أي مؤقّت، وبيشتغل
 * بس بعد ما العامل يسمع على المنفذ، وبيقف وبيقفل بنفس الترتيب.
 */
export interface InvoicePdfRuntime {
  /** فحص الـ readiness: بيرفض إلا في حالة التشغيل، وبيعيد قراية الحالة بعد `ping`. */
  readonly readiness: () => Promise<void>;
  /** بيفتح الموارد ويتحقق منها ويركّب الحلقات من غير ما يشغّل أي مؤقّت. */
  start(signal: AbortSignal): Promise<void>;
  /** بيشغّل الحلقات التلاتة مرة واحدة، وبس من حالة `prepared`. */
  activate(): void;
  /** بيقفل الوقوف في نفس اللحظة وبيستنى الإقلاع والحلقات تحسم. */
  stop(): Promise<void>;
  /**
   * بيوقف ثم بيقفل الموارد المملوكة مرة واحدة.
   *
   * @throws Error برمز `pdf_resource_release_failed` لو حلقة فشلت تقف أو مقبض فشل يقفل
   */
  close(): Promise<void>;
}

/** حالات التشغيل: `idle` ← `opening` ← `prepared` ← `running` ← `stopping` / `retired` / `closed`. */
type InvoicePdfState =
  "idle" | "opening" | "prepared" | "running" | "stopping" | "retired" | "closed";

/** الردّ الثابت لحالة مش جاهزة: `readiness` بيرفض بيه من غير تفاصيل. */
const notReady = (): Error => new Error("pdf_runtime_not_ready");

/**
 * بيصنع تشغيل PDF الفواتير، أو `null` لو مقفول (ADR-0043 §1). `INVOICE_PDFS_ENABLED` بيتقرا
 * الأول: ناقص أو فاضي أو `false` معناه مفيش تشغيل خالص — لا pool ولا عميل مخزن ولا فحص ولا
 * مؤقّت ولا مفتاح readiness — وأي قيمة تانية بتوقف الإقلاع بخطأ إعدادات مُنظَّف.
 *
 * التقسيم مقصود: `start(signal)` بيفتح ويتحقق ويركّب الاستطلاع والمسح والتنقية من غير مؤقّت
 * واحد، و`activate()` هو اللي بيشغّلهم بعد ما `listen()` ينجح. وقف أو تقاعد بيحصل في نفس
 * اللحظة، وكل مقبض مملوك بيتقفل مرة واحدة بس حتى لو وصل متأخر بعد وقوف. المقابض المستعارة
 * — المنصة والـ outbox — ما بتتقفلش من هنا أبدًا.
 *
 * @param deps البيئة والاعتمادات والمقابض المستعارة
 * @returns التشغيل قبل فتحه، أو `null` لو `INVOICE_PDFS_ENABLED` مقفول
 * @throws ConfigurationError لو المفتاح أو أي إعداد مش صحيح
 */
export function createInvoicePdfRuntime(deps: InvoicePdfRuntimeDeps): InvoicePdfRuntime | null {
  // The switch is read first: a disabled runtime constructs nothing below it.
  const { env, logger, wallNow, onRetired, timers, openResources, ...resources } = deps;
  const config = readPdfRuntimeConfig(env);
  if (config === null) return null;

  const open = openResources ?? openPdfRuntimeResources;
  const resourceDeps: PdfRuntimeResourceDeps = { ...resources, config };
  const loopTimers = timers === undefined ? {} : { timers };
  const { outbox, monotonicNow } = resources;

  let state: InvoicePdfState = "idle";
  let owned: PdfRuntimeResources | undefined;
  let loops: PdfLoop[] = [];
  let opening: AbortController | undefined;
  let startup: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let released: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let retired = false;
  let stopFailed = false;

  /** قفل الموارد المملوكة مرة واحدة؛ نفس الوعد في كل مرة. */
  function release(): Promise<void> {
    const handles = owned;
    if (handles === undefined) return Promise.resolve();
    return (released ??= (async () => {
      await handles.close();
    })());
  }

  /** تركيب الحلقات التلاتة على الموارد المفتوحة، بترتيب الاستطلاع ثم المسح ثم التنقية. */
  const compose = (handles: PdfRuntimeResources): PdfLoop[] => [
    createPdfJobPoller({
      finder: handles.finder,
      renderer: handles.renderer,
      store: handles.store,
      execute: handles.execute,
      logger,
      monotonicNow,
      onRetired: retire,
      ...loopTimers,
    }),
    createPdfEvidenceScheduler({
      finder: handles.finder,
      sweep: handles.sweep,
      scan: handles.scan,
      probes: handles.probes,
      logger,
      monotonicNow,
      wallNow,
      ...loopTimers,
    }),
    createPdfEvidencePurger({
      finder: handles.finder,
      outbox,
      logger,
      monotonicNow,
      ...loopTimers,
    }),
  ];

  /** التقاعد: الحالة بتتقلب في نفس اللحظة، وكل حلقة بتوقف، والمشرف بيتبلّغ مرة واحدة من غير انتظار. */
  function retire(): void {
    if (retired) return;
    retired = true;
    state = "retired";
    // Every PDF loop halts here and now: a retired worker claims, sweeps and purges nothing more.
    void stop();
    try {
      onRetired();
    } catch {
      // The supervisor's own failure is not this runtime's to report; the retirement stands.
    }
  }

  async function openRuntime(signal: AbortSignal): Promise<void> {
    const controller = new AbortController();
    opening = controller;
    // Linked to the caller's signal: a stop that reaches the worker stops the opening resources too.
    const link = () => controller.abort(signal.reason);
    signal.addEventListener("abort", link);
    try {
      if (signal.aborted) link();
      const handles = await open(resourceDeps, controller.signal);
      // Recorded the instant they arrive, so a stop that landed meanwhile still closes them exactly once.
      owned = handles;
      controller.signal.throwIfAborted();
      loops = compose(handles);
      state = "prepared";
    } catch (error) {
      // Resources that finished opening after the stop are released here; the stop's own error is kept.
      await release().catch(() => undefined);
      state = "closed";
      throw error;
    } finally {
      signal.removeEventListener("abort", link);
    }
  }

  function start(external: AbortSignal): Promise<void> {
    if (startup !== undefined) return startup;
    if (state !== "idle") return Promise.reject(new Error("pdf_runtime_stopped"));
    state = "opening";
    return (startup = openRuntime(external));
  }

  function activate(): void {
    if (state !== "prepared") return;
    try {
      for (const loop of loops) {
        // A stop or a retirement that lands between two loops starts nothing after it.
        if (state !== "prepared") return;
        loop.start();
      }
    } catch (error) {
      // A loop that refused to start leaves its siblings live: the same stop that drains a signal drains them.
      void stop();
      throw error;
    }
    // A stop or a retirement that lands inside the last `start()` is never reported as running.
    if (state === "prepared") state = "running";
  }

  function stop(): Promise<void> {
    if (stopping === undefined) {
      if (state !== "retired" && state !== "closed") state = "stopping";
      opening?.abort(new Error("pdf_runtime_stopped"));
      const drains = loops.map((loop) => {
        try {
          return Promise.resolve(loop.stop());
        } catch (error) {
          return Promise.reject(error);
        }
      });
      // Settled, never rejected: a startup that failed is reported by `start()`, and a loop that failed to
      // stop is remembered here, because `close()` must not report a clean release over it.
      stopping = Promise.allSettled([startup ?? Promise.resolve(), ...drains]).then((results) => {
        if (results.slice(1).some((outcome) => outcome.status === "rejected")) stopFailed = true;
      });
    }
    return stopping;
  }

  async function readiness(): Promise<void> {
    const handles = owned;
    if (state !== "running" || handles === undefined) throw notReady();
    await handles.ping();
    // Read again after the wait: a stop or a retirement that landed during the ping is never "up".
    if (state !== "running") throw notReady();
  }

  async function shutdown(): Promise<void> {
    let failed = false;
    try {
      await stop();
    } catch {
      failed = true;
    }
    // Read once every loop has settled: that is the first moment a failed stop is known.
    if (stopFailed) failed = true;
    try {
      await release();
    } catch {
      failed = true;
    }
    state = "closed";
    if (failed) throw new Error("pdf_resource_release_failed");
  }

  function close(): Promise<void> {
    return (closing ??= shutdown());
  }

  return { readiness, start, activate, stop, close };
}
