import type { Logger } from "@eyadex/observability";

// Long enough for the first job's own budget and grace, so a SIGTERM lets the work in flight record its
// outcome instead of abandoning it. The supervisor's stop grace period must exceed the watchdog.
export const SHUTDOWN_TIMEOUT_MS = 30_000;
// Past the release budget above: a release still inside its own timeout is not a stuck shutdown.
export const SHUTDOWN_WATCHDOG_MS = 45_000;
// ADR-0043 §5: an enabled invoice PDF runtime adds a 30 s render and its cleanup to the drain.
export const EXTENDED_SHUTDOWN_TIMEOUT_MS = 75_000;
export const EXTENDED_SHUTDOWN_WATCHDOG_MS = 90_000;

/** ما اللي بدأ الوقوف: إشارة نظام، إغلاق صريح، تقاعد من التشغيل، أو إخفاق في الإقلاع. */
export type WorkerStopTrigger = "SIGTERM" | "SIGINT" | "app.close()" | "retire" | "startup";

/** سياسة الخروج: ميزانية التصريف، وميزانية الواقي، وهل العملية بتقفل بنفسها. */
export interface WorkerExitPolicy {
  /** سقف التصريف من لحظة الطلب: انتظار الإقلاع ثم `stop` ثم `closeApplication` ثم `release`. */
  readonly drainMs: number;
  /** السقف الأقصى للوقوف كله، الإقلاع العالق مشمول. */
  readonly watchdogMs: number;
  readonly useProcessExit: boolean;
  readonly exit: (code: 0 | 1) => void;
}

/** مقبض مؤقّت؛ `unref` موجودة بس عشان يتعمل عليها تأكيد إنها عمرها ما بتتنادى. */
export interface WorkerShutdownTimerHandle {
  unref?(): unknown;
}

/** مؤقّتات وساعة الوقوف؛ نقطتها القابلة للحقن هي اللي بتخلّي الاختبارات تمشي الحدود بدقة. */
export interface WorkerShutdownTimers {
  setTimeout(callback: () => void, ms: number): WorkerShutdownTimerHandle;
  clearTimeout(handle: WorkerShutdownTimerHandle): void;
  now(): number;
}

/** إشراف وقوف العامل: القفل، والإشارة، وبوابة الإقلاع. */
export interface WorkerShutdown {
  /** بتتنقض في نفس اللحظة اللي أول طلب وقوف بيحصل فيها. */
  readonly signal: AbortSignal;
  readonly stopping: boolean;
  readonly retired: boolean;
  /** بيسجّل مستمعي `SIGTERM` و`SIGINT` مرة واحدة؛ بيتشالوا لما الوقوف يخلص. */
  install(): void;
  /** تقاعد من جوه العملية: بيرجع في نفس اللحظة، والخروج النهائي بيحصل `1`. */
  retire(): void;
  /** بيقفل الوقوف وبيصرف كل حاجة؛ نفس الوعد في كل مرة. */
  request(trigger: WorkerStopTrigger): Promise<void>;
  /** بيفتح البوابة: الإقلاع خلص أو فشل، فالتصريف يقدر يكمّل. */
  startupSettled(): void;
}

/** اعتمادات الإشراف: المسجّل، والسياسة، وخطوات التصريف التلاتة. */
export interface WorkerShutdownDeps {
  readonly logger: Logger;
  readonly policy: WorkerExitPolicy;
  /** بيتنادى في نفس لحظة الطلب: بيوقف الالتقاط الجديد وبيستنى الشغل اللي في الطيران. */
  readonly stop: () => Promise<void>;
  /** بيقفل العملاء والـ pools؛ آخر خطوة، وبعد ما كل شغل وقف. */
  readonly release: () => Promise<void>;
  /** بيقفل تطبيق Nest بعد ما الشغل وقف، قبل ما الـ pools تتقفل. */
  readonly closeApplication: () => Promise<void>;
  /** بيتنادى لو التصريف فشل أو تعدّى وقته؛ في الإنتاج الخروج بيتعمل من `policy`. */
  readonly onUncleanShutdown?: (signal: string) => void;
  readonly timers?: WorkerShutdownTimers;
}

/** المؤقّتات الحقيقية: `setTimeout` مرجَّع (من غير `unref`) وساعة الحائط. */
const REAL_TIMERS: WorkerShutdownTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
  now: () => Date.now(),
};

const isSignal = (trigger: WorkerStopTrigger): boolean =>
  trigger === "SIGTERM" || trigger === "SIGINT";

/**
 * بيصنع إشراف وقوف العامل (ADR-0043 §5) بديل `enableShutdownHooks` بتاع Nest: أول طلب وقوف —
 * إشارة، إغلاق صريح، أو تقاعد — بيقفل في نفس اللحظة قبل أي انتظار، وبيسلّح واقي واحد مرجَّع
 * بيغطي الإقلاع العالق والوقوف كله، وبيقطع إشارة الوقوف، وبيوقف الشغل. التصريف بيستنى إقلاع
 * العامل يحسم الأول، وبعدين بيوقف الحلقات، ويقفل التطبيق، ويقفل الموارد، وكل خطأ بيتحسب
 * فشل تصريف.
 *
 * الخروج تحت `useProcessExit`: تقاعد أو تصريف فشل أو تعدّى وقته = `1`، وإشارة نظيفة = `0`.
 * الإغلاق الصريح من غير إشارة ولا تقاعد ما بيفرضش خروج، والتصريف اللي بدأه إخفاق إقلاع بيسيب
 * الخروج لصاحبه (`bootWorker`) عشان يشخّص السبب الأول قبل ما يقفل؛ الواقي وميعاد التصريف
 * بيقطعوا الإقلاع العالق بنفسهم.
 *
 * مفيش نص خام بيوصل السجل أبدًا: لا رسالة خطأ ولا سبب، والمسجّل لو رمى ما بيوقفش حاجة.
 *
 * @param deps المسجّل والسياسة وخطوات التصريف
 * @returns الإشراف قبل أي وقوف
 */
export function createWorkerShutdown(deps: WorkerShutdownDeps): WorkerShutdown {
  const { policy, timers = REAL_TIMERS } = deps;
  const controller = new AbortController();
  let openGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    openGate = resolve;
  });

  let stopping = false;
  let retired = false;
  let firstTrigger: WorkerStopTrigger = "app.close()";
  let requestedAt = 0;
  let shutdown: Promise<void> | undefined;
  let watchdog: WorkerShutdownTimerHandle | undefined;
  let drainTimer: WorkerShutdownTimerHandle | undefined;
  let draining: Promise<unknown> = Promise.resolve();
  let drainTimedOut = false;
  let failed = false;
  let finished = false;
  let exited = false;
  let listening = false;

  /** المسجّل لو رمى ما يوقفش الإقفال ولا التصريف ولا الخروج. */
  const say = (write: () => void): void => {
    try {
      write();
    } catch {
      // The line is lost; the shutdown is not.
    }
  };

  const exitOnce = (code: 0 | 1): void => {
    if (exited || !policy.useProcessExit) return;
    exited = true;
    try {
      policy.exit(code);
    } catch {
      // An exit that refused changes nothing here: nothing else is left to try.
    }
  };

  /** الإغلاق الصريح مش إشارة: صاحبه بيشوف نتيجة الوعد بنفسه. */
  const reportUnclean = (): void => {
    if (firstTrigger === "app.close()") return;
    try {
      deps.onUncleanShutdown?.(firstTrigger);
    } catch {
      // A listener that threw is not allowed to stop the exit that follows it.
    }
  };

  const onTerm = (): void => void request("SIGTERM");
  const onInterrupt = (): void => void request("SIGINT");
  const removeListeners = (): void => {
    if (!listening) return;
    listening = false;
    process.removeListener("SIGTERM", onTerm);
    process.removeListener("SIGINT", onInterrupt);
  };
  const clearTimers = (): void => {
    if (watchdog !== undefined) timers.clearTimeout(watchdog);
    if (drainTimer !== undefined) timers.clearTimeout(drainTimer);
    watchdog = undefined;
    drainTimer = undefined;
  };

  /** آخر سطر: اللي وقف فشل ولا كمّل، وبعده الخروج حسب من بدأ. */
  function finish(): void {
    if (finished) return;
    finished = true;
    clearTimers();
    removeListeners();
    // The drain deadline already wrote the last line and asked for the exit: a late end adds no verdict.
    if (drainTimedOut) return;
    const fields = { signal: firstTrigger, ms: timers.now() - requestedAt };
    if (failed) {
      // No raw error on this line: its message can carry anything a step caught.
      say(() => deps.logger.error(fields, "worker shutdown failed"));
      reportUnclean();
    } else {
      say(() => deps.logger.info(fields, "worker shutdown completed"));
    }
    // A drain that a startup failure began leaves the exit to its owner: bootWorker still has the cause to
    // log. A signal that arrived first is what began this drain, so it keeps its own verdict.
    if (firstTrigger !== "startup") {
      if (retired || failed) exitOnce(1);
      else if (isSignal(firstTrigger)) exitOnce(0);
    }
  }

  /** الواقي: عدّى كل ميزانية، فاللي لسه شغّال بيتسيب والخروج عمره ما يكون نظيف. */
  function onWatchdog(): void {
    if (finished) return;
    finished = true;
    clearTimers();
    removeListeners();
    say(() => deps.logger.fatal({ signal: firstTrigger }, "worker shutdown timed out"));
    try {
      deps.onUncleanShutdown?.(firstTrigger);
    } catch {
      // A listener that threw is not allowed to stop the exit that follows it.
    }
    exitOnce(1);
  }

  /** ميعاد التصريف: الشغل لسه بيصرف، فالـ pools ما بتتقفلش بدري. */
  function onDrainDeadline(): void {
    drainTimer = undefined;
    drainTimedOut = true;
    say(() =>
      deps.logger.error(
        { signal: firstTrigger, ms: timers.now() - requestedAt },
        "worker shutdown timed out",
      ),
    );
    reportUnclean();
    exitOnce(1);
  }

  /** التصريف خلص بالواقي أو بميعاده؛ مفيش خطوة تانية بتاخد مكان بعده. */
  const ended = (): boolean => finished || drainTimedOut;

  async function drain(): Promise<void> {
    // A stop that arrived during startup waits until the loops and pools it names are all registered.
    await gate;
    if (finished) return;
    // Counted from the request, not from here: the wait for the startup is part of the drain's budget.
    const remaining = Math.max(0, policy.drainMs - (timers.now() - requestedAt));
    drainTimer = timers.setTimeout(onDrainDeadline, remaining);
    // Each step is awaited here itself and is never allowed to escape: a rejected or a throwing step is
    // a failed drain, and the steps after it still run.
    await draining;
    if (!ended()) {
      try {
        await deps.closeApplication();
      } catch {
        failed = true;
      }
    }
    if (!ended()) {
      try {
        await deps.release();
      } catch {
        failed = true;
      }
    }
    finish();
  }

  function request(trigger: WorkerStopTrigger): Promise<void> {
    // A retirement that lands after a signal still decides the exit code.
    if (trigger === "retire") retired = true;
    // The same drain for every later request: no second watchdog, no second "started" line.
    if (shutdown !== undefined) return shutdown;
    stopping = true;
    firstTrigger = trigger;
    requestedAt = timers.now();
    // Reserved first: a request made from inside stop() joins this drain instead of starting another.
    shutdown = drain();
    // Referenced on purpose and never reset: it covers a stuck startup and the whole shutdown.
    watchdog = timers.setTimeout(onWatchdog, policy.watchdogMs);
    say(() => deps.logger.info({ signal: trigger }, "worker shutdown started"));
    controller.abort(new Error("worker_shutdown"));
    try {
      // Here and now, never in a continuation: the loops must see the stop before this returns.
      draining = Promise.resolve(deps.stop()).then(
        () => undefined,
        () => {
          failed = true;
        },
      );
    } catch {
      failed = true;
      draining = Promise.resolve();
    }
    return shutdown;
  }

  function startupSettled(): void {
    openGate();
  }

  function install(): void {
    if (listening || stopping) return;
    listening = true;
    process.on("SIGTERM", onTerm);
    process.on("SIGINT", onInterrupt);
  }

  return {
    signal: controller.signal,
    get stopping(): boolean {
      return stopping;
    },
    get retired(): boolean {
      return retired;
    },
    install,
    // Returns at once: the supervisor is told out of the callback, never through its own drain.
    retire(): void {
      void request("retire");
    },
    request,
    startupSettled,
  };
}
