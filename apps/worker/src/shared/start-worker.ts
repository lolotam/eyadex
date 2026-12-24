import type { Logger } from "@eyadex/observability";

import type { WorkerShutdown } from "./worker-shutdown.ts";

/** حلقة عمل: بتتشغّل مرة وبتقفل بوعد بيتحلّم لما شغلها في الطيران يحسم. */
export interface WorkerLoop {
  start(): void;
  stop(): Promise<void>;
}

/** تشغيل اختياري بيتفتح على مرحلتين: الفتح والتحقق الأول، والتشغيل بعد ما العامل يسمع. */
export interface PreparedWorkerRuntime {
  /** بيفتح موارد التشغيل ويتحقق منها؛ إشارة الوقوف بتقطعه. */
  start(signal: AbortSignal): Promise<void>;
  /** بيشغّل التشغيل؛ مالوش معنى قبل `listen()`. */
  activate(): void;
}

/** تشغيل شغال من قبل بيفتح عملاءه في `start()` وبيقفلهم في `stop()`. */
export interface ExistingWorkerRuntime {
  start(): Promise<void>;
  stop(): Promise<void>;
}

/** اعتمادات إقلاع العامل؛ كلها واجهات عامة من غير أي مجال بيزنس. */
export interface StartWorkerDeps {
  readonly shutdown: WorkerShutdown;
  readonly runtime: Pick<PreparedWorkerRuntime, "start" | "activate"> | null;
  readonly exportsRuntime?: Pick<ExistingWorkerRuntime, "start" | "stop"> | null;
  readonly listen: () => Promise<unknown>;
  readonly loops: readonly WorkerLoop[];
  readonly logger: Logger;
}

/** بينفّذ وقف ممكن يرمي بشكل متزامن جوه promise، فالخطأ الأصلي مش بيتكتم. */
const attempt = (step: () => unknown): Promise<unknown> => Promise.resolve().then(step);

/**
 * بيقلع العامل بالترتيب الواحد المسموح (ADR-0043 §5): فتح التشغيل الاختياري والتحقق منه، ثم
 * فتح تشغيل التصدير، ثم الاستماع على المنفذ، وبعدها بس تشغيل الاختياري والحلقات. إشارة الوقوف
 * بيتفحص وجودها قبل وبعد كل انتظار وقبل كل تشغيل، فوقف واصل في نص الإقلاع ما بيشغّلش حاجة
 * بعده.
 *
 * بوابة الإقلاع (`startupSettled`) بتتفتح في `finally` دايمًا: نجح الإقلاع أو فشل أو اتقطع،
 * فالوقوف اللي مستنيها عمره ما يتزنق.
 *
 * @param deps إشراف الوقوف والتشغيلات والحلقات
 * @throws سبب إشارة الوقوف لو وصلت في نص الإقلاع، وخطأ أي خطوة زي ما هو
 */
export async function startWorker(deps: StartWorkerDeps): Promise<void> {
  const { shutdown, runtime, exportsRuntime, listen, loops, logger } = deps;
  const signal = shutdown.signal;
  try {
    signal.throwIfAborted();
    await runtime?.start(signal);
    signal.throwIfAborted();
    if (exportsRuntime) {
      let starting = Promise.resolve();
      try {
        starting = exportsRuntime.start();
        await starting;
      } finally {
        // Its client is open by now: a stop that landed in this window stops it before anything closes.
        if (signal.aborted)
          await Promise.allSettled([starting, attempt(() => exportsRuntime.stop())]);
      }
      signal.throwIfAborted();
    }
    await listen();
    signal.throwIfAborted();
    runtime?.activate();
    signal.throwIfAborted();
    for (const loop of loops) {
      // Before each loop as well: a stop that lands while the loops start leaves the rest unstarted.
      signal.throwIfAborted();
      loop.start();
    }
    logger.info({ capability: { name: "WORKER", state: "LISTENING" } }, "worker started");
  } finally {
    // Before any shutdown waits on it: the owner has registered everything this startup opened.
    shutdown.startupSettled();
  }
}
