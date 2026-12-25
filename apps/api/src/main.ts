import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { systemUuidV7 } from "@eyadex/ids";
import { createLogger } from "@eyadex/observability";

import { createApp, SHUTDOWN_WATCHDOG_MS, watchShutdown } from "./app.ts";
import { composeInvoicePdfs, type InvoicePdfBoot } from "./app-invoice-pdfs.ts";
import { readConfig } from "./shared/config.ts";
import { API_LOG_EVENTS } from "./shared/log-events.ts";
import { reportExportRuntimeFromEnv } from "./shared/blob/report-export-config.ts";

const config = readConfig(process.env);
const logger = createLogger(config.LOG_LEVEL, { events: API_LOG_EVENTS });

// Declared outside the boot's try, because its catch is what closes them when the boot fails.
let invoicePdfs: InvoicePdfBoot | null = null;
let app: NestFastifyApplication | undefined;

try {
  // The one production decision about invoice PDFs (ADR-0044 §2): read once, before the app exists.
  invoicePdfs = composeInvoicePdfs(process.env);
  // The same composition under a name that cannot be reassigned, so that the shutdown hook below holds
  // the enabled boot itself or is not set at all.
  const boot = invoicePdfs;
  // UUID v7 on the system clock and Web Crypto — bound here, at the composition root.
  app = await createApp(
    {
      ids: systemUuidV7(),
      mountAuth: true,
      mountPlatform: true,
      mountInvitations: true,
      mountClinic: true,
      financeExports: reportExportRuntimeFromEnv(process.env),
      // Off is absent, not an empty runtime: the three facets come from the one composition or not at all.
      invoicePdfStatus: boot?.facets.invoicePdfStatus,
      invoicePdfRequest: boot?.facets.invoicePdfRequest,
      invoicePdfDownload: boot?.facets.invoicePdfDownload,
      // The composition's stop is also its cleanup: after the downloads have drained, before the pool
      // closes (ADR-0044 §6).
      ...(boot === null ? {} : { onShutdown: () => boot.release() }),
    },
    { logger },
  );
  // useProcessExit: Nest's own shutdown re-raises the signal once the hooks are done, and the orchestrator
  // reads that exit (143) as a crash. With it, a finished shutdown — release included — exits 0, and the
  // watchdog below is what a shutdown that never finishes gets instead.
  // Only the stop signals: an empty list would also catch SIGSEGV/SIGABRT and turn a crash into exit 0.
  app.enableShutdownHooks(["SIGTERM", "SIGINT"], { useProcessExit: true });
  watchShutdown({ logger, timeoutMs: SHUTDOWN_WATCHDOG_MS });
  // Enabled only: the pipeline proves its database and its bucket before anything listens. The stop
  // handling above is already in place by then, so a signal during the proof latches the boot's stop and
  // cuts the probe, and a stopped proof never reaches listen.
  if (boot !== null) await boot.prove(app);
  await app.listen({ host: config.HOST, port: config.PORT });
  logger.info({ capability: { name: "API", state: "LISTENING" } }, "api started");
} catch (error) {
  // A boot that fails may have opened the invoice PDF client before any shutdown hook existed to close
  // it (ADR-0044 §6). Closing the app runs the drain and the hooks, which release that client; the
  // release is awaited once more for a boot that never got as far as an app.
  // A failed close or release is dropped here: the hook has written its own line for a failed release,
  // and no second failure may replace the one that stopped the boot.
  await app?.close().catch(() => undefined);
  await invoicePdfs?.release().catch(() => undefined);
  // Only the sanitised diagnostic is logged — the error's message can carry an environment value.
  logger.fatal({ err: error }, "api failed to start");
  process.exit(1);
}
