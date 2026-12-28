import "reflect-metadata";

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Module, type DynamicModule } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import type { Logger } from "@eyadex/observability";
import { LogController } from "fastify";

import { HealthController } from "./shared/health.controller.ts";
import { READINESS, ReadyController, type ReadinessChecks } from "./shared/ready.controller.ts";
import {
  createWorkerShutdown,
  SHUTDOWN_TIMEOUT_MS,
  SHUTDOWN_WATCHDOG_MS,
  type WorkerExitPolicy,
  type WorkerShutdown,
} from "./shared/worker-shutdown.ts";

export {
  EXTENDED_SHUTDOWN_TIMEOUT_MS,
  EXTENDED_SHUTDOWN_WATCHDOG_MS,
  SHUTDOWN_TIMEOUT_MS,
  SHUTDOWN_WATCHDOG_MS,
} from "./shared/worker-shutdown.ts";

export interface WorkerDependencies {
  /**
   * Stops polling and waits for the event in flight to record its outcome. Runs first in the shutdown, so
   * no claim still holds a row when `release` closes the pools.
   */
  readonly stop?: () => Promise<void>;
  /** The pools `/health/ready` pings. */
  readonly readiness?: ReadinessChecks;
  /** Releases what main.ts opened. Runs on app.close() and on SIGTERM/SIGINT, after `stop`. */
  readonly release?: () => Promise<void>;
  /**
   * What a signal- or retirement-started shutdown whose drain failed or ran out of its budget does once
   * it is logged. Without it the exit is the shutdown policy's own (`exit(1)` under `useProcessExit`).
   */
  readonly onUncleanShutdown?: (signal: string) => void;
  /**
   * The supervisor that owns the shutdown. main.ts installs its own before the first await, so a stop
   * request never arrives while the worker is half-constructed; without one a local supervisor is
   * created that never exits the process.
   */
  readonly shutdown?: WorkerShutdown;
}

/** مقبض بيتفتح وقت الإقلاع: حلقة ليها `stop`، أو مورد ليها `close`، أو الاتنين. */
export type WorkerHandle = { stop(): Promise<void> } | { close(): unknown };

/** اعتماد صنع إشراف الوقوف؛ التطبيق بيتقرا وقت الوقوف مش وقت التسجيل، لأنه بيتخلق بعده. */
export interface WorkerSupervisorDeps {
  readonly logger: Logger;
  readonly policy: WorkerExitPolicy;
  readonly application: () => NestFastifyApplication | undefined;
}

/**
 * ملكية إقلاع العامل (ADR-0043 §5): كل مقبض بيتسجّل من اللحظة اللي بيفتح فيها والتصريف بيقرا
 * القوايم حيّة، فإخفاق الإقلاع في أي مرحلة ما بيسرّبش pool. ترتيب التصريف ثابت: الشغل بيوقف،
 * والتطبيق بيتقفل، والموارد بتتقفل من الأحدث للأقدم.
 */
export interface WorkerOwnership {
  /** تسجيل مقبض أو أكثر؛ اللي عنده `stop` بيتحسب شغل واللي عنده `close` بيتحسب مورد. */
  keep(...handles: readonly WorkerHandle[]): void;
  /** قفل كل الموارد المسجّلة، وكل واحدة بياخد فرصتها حتى لو اللي قبلها فشلت. */
  release(): Promise<void>;
  /** صنع إشراف الوقوف على اللي اتسجّل وتركيب مستمعي الإشارات قبل أي انتظار. */
  supervise(deps: WorkerSupervisorDeps): WorkerShutdown;
}

@Module({})
class WorkerModule {
  static forRoot(deps: WorkerDependencies): DynamicModule {
    return {
      module: WorkerModule,
      controllers: [HealthController, ReadyController],
      providers: [{ provide: READINESS, useValue: deps.readiness ?? {} }],
    };
  }
}

/**
 * Kills the process when a shutdown that a signal started never finishes. Kept for a caller that has no
 * supervisor; production uses `createWorkerShutdown`, whose single watchdog covers the same case. The
 * normal path exits 0, so a non-zero exit means the shutdown genuinely failed.
 *
 * @param logger    the sanitising logger, for the one line the watchdog writes
 * @param timeoutMs how long the shutdown may take
 * @param signals   the signals that start it
 * @param onTimeout what giving up does; production exits the process, a test records it
 */
export function watchShutdown({
  logger,
  timeoutMs,
  signals = ["SIGTERM", "SIGINT"],
  onTimeout = () => process.exit(1),
}: {
  readonly logger: Logger;
  readonly timeoutMs: number;
  readonly signals?: readonly string[];
  readonly onTimeout?: (signal: string) => void;
}): void {
  for (const signal of signals) {
    process.once(signal, () => {
      // Referenced on purpose: when every handle is already closed and a hook awaits a promise that never
      // settles, an unref'd timer would let Node drain and exit 0 before it fired. A clean shutdown ends in
      // process.exit (useProcessExit), so this timer never delays one.
      setTimeout(() => {
        logger.fatal({ signal }, "worker shutdown timed out");
        onTimeout(signal);
      }, timeoutMs);
    });
  }
}

/**
 * The logger Fastify itself holds. Fastify announces every address it bound with a bare string
 * ("Server listening at http://…"), and that text is not a catalogued event, so the sanitiser would print
 * it as a placeholder that says nothing. Only a bare string is dropped here: every line this codebase writes
 * passes a log object first, and a per-request logger is a real pino child of the shared logger.
 *
 * @param logger the shared sanitising logger
 * @returns the logger to hand Fastify as its `loggerInstance`
 */
function frameworkLogger(logger: Logger): Logger {
  // A child, not the root: `info` is replaced on this one object only. A per-request logger Fastify derives
  // from it inherits the override, so `this` is honoured — that logger's bindings stay on the line.
  const framework = logger.child({});
  const original = framework.info;
  framework.info = function info(this: Logger, object: unknown, message?: string) {
    if (typeof object !== "string") original.call(this, object, message);
  };
  return framework;
}

/** بينفّذ قفل ممكن يرمي بشكل متزامن جوه promise، فالخطأ يطلع كـ rejection مش exception. */
const settle = (close: () => unknown): Promise<unknown> => Promise.resolve().then(close);
/** القفل الحقيقي لكل تطبيق ملفوف، محفوظ من غير الغلاف؛ الإشراف بياخده من هنا وقت قفل التطبيق. */
const rawCloses = new WeakMap<NestFastifyApplication, () => Promise<void>>();

/**
 * بيقرا هل الوحدة دي نقطة دخول العملية مش مجرد وحدة مستوردة (زي تحت Vitest). المسار بيتقارن
 * بعد `realpath` حيث يتحل، وبالمسار المطلق حيث ما يتحلش.
 *
 * @param moduleUrl `import.meta.url` بتاع الوحدة
 * @returns `true` لو العامل اتنادى باسمها من سطر الأوامر
 */
export function isMainEntry(moduleUrl: string): boolean {
  const invoked = process.argv[1];
  if (invoked === undefined || process.env["VITEST"] !== undefined) return false;
  const canonical = (target: string): string => {
    try {
      return realpathSync(target);
    } catch {
      return resolve(target);
    }
  };
  return canonical(invoked) === canonical(fileURLToPath(moduleUrl));
}

/** بيصنع ملكية إقلاع العامل الفاضية: سجلّين بيتعمروا وقت الإقلاع والتصريف بيقراهم حيّة. */
export function createWorkerOwnership(): WorkerOwnership {
  const running: { stop(): Promise<void> }[] = [];
  const opened: { close(): unknown }[] = [];
  // Each stop starts before this function returns; the wrapper only turns a sync throw into a rejection.
  const startStop = (loop: { stop(): Promise<void> }): Promise<unknown> => {
    try {
      return Promise.resolve(loop.stop());
    } catch (error) {
      return Promise.reject(error);
    }
  };
  // Never fail-fast: no pool closes under a loop still draining; the first rejection is rethrown.
  const stop = (): Promise<void> =>
    Promise.allSettled(running.map(startStop)).then((outcomes) => {
      const failure = outcomes.find((outcome) => outcome.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
    });
  const release = async (): Promise<void> => {
    // Newest first, and every handle gets its turn even when an earlier one failed to close.
    const outcomes = await Promise.allSettled(
      [...opened].reverse().map((handle) => settle(() => handle.close())),
    );
    const failure = outcomes.find((outcome) => outcome.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  };
  return {
    keep(...handles) {
      for (const handle of handles) {
        if ("stop" in handle) running.push(handle);
        if ("close" in handle) opened.push(handle);
      }
    },
    release,
    supervise({ logger, policy, application }) {
      const shutdown = createWorkerShutdown({
        logger,
        policy,
        stop,
        release,
        closeApplication: () => {
          const app = application();
          if (app === undefined) return Promise.resolve();
          return rawCloses.get(app)?.() ?? Promise.resolve();
        },
      });
      // From here a signal is ours: everything registered so far was opened synchronously.
      shutdown.install();
      return shutdown;
    },
  };
}

/**
 * Wraps the application so that `close(signal?)` starts the supervisor's shutdown in the same instant it
 * is called, exactly like a signal does. An outer proxy, not a reassignment: the application Nest returns
 * is itself a proxy, and every other member keeps reaching Nest's own one. The application's real close
 * is the supervisor's to call, after the work has stopped.
 *
 * @param app       the initialised Nest application
 * @param shutdown  the supervisor that owns the drain
 * @returns the same application, with `close` routed through the supervisor
 */
function supervised(app: NestFastifyApplication, shutdown: WorkerShutdown): NestFastifyApplication {
  return new Proxy(app, {
    get(target, property) {
      if (property === "close") {
        return (signal?: string): Promise<void> =>
          shutdown.request(signal === "SIGTERM" || signal === "SIGINT" ? signal : "app.close()");
      }
      // Bound to Nest's own proxy: its methods are wrappers for the real instance behind it.
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * Builds the worker's Nest application: the liveness and readiness routes, the shared sanitising logger,
 * and a `close` that starts the ordered shutdown (ADR-0043 §5). Nest's signal hooks are never enabled:
 * `worker.enableShutdownHooks()` would exit 0 underneath a retirement. Nest's console logger is off — a
 * startup error is thrown to main.ts, which logs it sanitised.
 *
 * @param deps    how to stop and release resources once the jobs have stopped
 * @param logger  the shared sanitising logger
 * @param policy  the local supervisor's budgets and exit, when `deps.shutdown` is omitted
 * @returns an initialised application, not yet listening
 */
export async function createWorker(
  deps: WorkerDependencies,
  logger: Logger,
  policy?: Partial<WorkerExitPolicy>,
): Promise<NestFastifyApplication> {
  const adapter = new FastifyAdapter({
    loggerInstance: frameworkLogger(logger),
    // One safe line per request is logged by the routes that exist; Fastify's own request log would
    // serialise the raw URL, so it is off.
    logController: new LogController({ disableRequestLogging: true }),
  });
  const app = await NestFactory.create<NestFastifyApplication>(
    WorkerModule.forRoot(deps),
    adapter,
    {
      logger: false,
      abortOnError: false,
    },
  );
  await app.init();
  // Captured before the proxy exists: closing the application must never re-enter the shutdown.
  const rawClose = app.close.bind(app);
  const shutdown =
    deps.shutdown ??
    // A caller that brought no supervisor gets the same drain, but it never exits the process.
    createWorkerShutdown({
      logger,
      policy: {
        drainMs: policy?.drainMs ?? SHUTDOWN_TIMEOUT_MS,
        watchdogMs: policy?.watchdogMs ?? SHUTDOWN_WATCHDOG_MS,
        useProcessExit: policy?.useProcessExit ?? false,
        exit: policy?.exit ?? (() => undefined),
      },
      stop: deps.stop ?? (async () => undefined),
      release: deps.release ?? (async () => undefined),
      closeApplication: rawClose,
      ...(deps.onUncleanShutdown === undefined
        ? {}
        : { onUncleanShutdown: deps.onUncleanShutdown }),
    });
  // An injected supervisor is opened by its owner's startup; this application is the local one's whole start.
  if (deps.shutdown === undefined) shutdown.startupSettled();
  const wrapped = supervised(app, shutdown);
  rawCloses.set(wrapped, rawClose);
  return wrapped;
}
