import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { ConfigurationError } from "@eyadex/observability";

import type { InvoicePdfDownloadRuntime } from "./modules/billing/index.ts";
import {
  readInvoicePdfApiConfig,
  type InvoicePdfReadOptions,
} from "./shared/blob/invoice-pdf-api-config.ts";
import { S3InvoicePdfObjects } from "./shared/blob/s3-invoice-pdf-objects.ts";
import { DATABASE } from "./shared/database.provider.ts";
import { verifyInvoicePdfApiDatabase } from "./shared/invoice-pdf-prerequisites.ts";

/**
 * What one enabled composition adds to `AppDependencies` (ADR-0044 §2): the three routes of one
 * pipeline, carrying the same renderer revision, and the one object client the download answers through.
 */
export interface InvoicePdfFacets {
  readonly invoicePdfStatus: { readonly rendererRevision: string };
  readonly invoicePdfRequest: { readonly rendererRevision: string };
  readonly invoicePdfDownload: InvoicePdfDownloadRuntime;
}

/**
 * An enabled invoice PDF pipeline and what it owns for the life of the process: the facets the app is
 * built with, the proof that has to pass before anything listens, and the stop that is also its cleanup.
 */
export interface InvoicePdfBoot {
  /** Given to `createApp`, with `onShutdown` set to this boot's `release`. */
  readonly facets: InvoicePdfFacets;
  /**
   * The proof before listening (ADR-0044 §6), at most once per boot: the database baseline first,
   * awaited through its completion, then the bucket. A failed database proof makes no bucket call.
   *
   * @param app the initialised application, not yet listening; only its shared `DATABASE` is read
   * @returns a promise that settles once both checks passed
   * @throws Error `invoice_pdf_boot_stopped` once `release` has begun, and on any call after the first
   * @throws ConfigurationError the failing check's own error, unchanged, when nothing stopped the boot
   */
  prove(app: NestFastifyApplication): Promise<void>;
  /**
   * Latches stop, cuts a bucket probe in flight, waits for a proof in flight to settle, then closes the
   * owned client. Idempotent, and safe before, during and after `prove`.
   *
   * @returns a promise that settles once the client is closed
   */
  release(): Promise<void>;
}

const bootStopped = (): Error => new Error("invoice_pdf_boot_stopped");

/**
 * The one object client of the process, or a refusal naming the two settings its constructor parses
 * (the endpoint and the region): a client library's fault can quote either value.
 *
 * @param read the validated reader settings
 * @returns the client, owned by the boot it is given to
 * @throws ConfigurationError when the client could not be constructed
 */
function openReadClient(read: InvoicePdfReadOptions): S3InvoicePdfObjects {
  try {
    return new S3InvoicePdfObjects(read);
  } catch {
    throw new ConfigurationError("API", [
      "INVOICE_PDF_READ_S3_ENDPOINT",
      "INVOICE_PDF_READ_S3_REGION",
    ]);
  }
}

/**
 * The two checks before listening, each exactly once and in this order. Stop is consulted before the
 * bucket call, so a stop that began during the database proof never starts a probe just to cut it.
 *
 * @param objects the boot's object client
 * @param app    the initialised application
 * @param stop   the boot's own stop signal, carried into the bucket probe
 * @returns a promise that settles once both checks passed
 * @throws Error `invoice_pdf_boot_stopped` when stop began before the bucket call
 * @throws ConfigurationError the failing check's own error
 */
async function runProof(
  objects: S3InvoicePdfObjects,
  app: NestFastifyApplication,
  stop: AbortSignal,
): Promise<void> {
  await verifyInvoicePdfApiDatabase(app.get(DATABASE));
  if (stop.aborted) throw bootStopped();
  await objects.verifyBucket(stop);
}

/**
 * The stop, once: the latch is set before the first await, so it holds in the caller's own tick, and
 * the client closes only after the proof that was running has ended its database work.
 *
 * @param objects the boot's object client
 * @param stop    the boot's own stop controller
 * @param proof   the proof that was started, in a form that never rejects; none was started when absent
 * @returns a promise that settles once the client is closed
 */
async function closeOnce(
  objects: S3InvoicePdfObjects,
  stop: AbortController,
  proof: Promise<void> | undefined,
): Promise<void> {
  stop.abort();
  await proof;
  objects.close();
}

/**
 * Builds the boot around the client it owns. Stop is a latch here and nowhere else: `release` sets it,
 * `prove` reads it before its bucket call, and the bucket probe receives the same signal.
 *
 * @param objects          the one object client of the process
 * @param rendererRevision the revision all three facets carry
 * @returns the boot
 */
function startInvoicePdfBoot(
  objects: S3InvoicePdfObjects,
  rendererRevision: string,
): InvoicePdfBoot {
  const stop = new AbortController();
  // The proof that was started, in a form that never rejects: release waits for it whatever it answered.
  let proof: Promise<void> | undefined;
  let closing: Promise<void> | undefined;

  return {
    facets: {
      invoicePdfStatus: { rendererRevision },
      invoicePdfRequest: { rendererRevision },
      invoicePdfDownload: { rendererRevision, objects },
    },
    prove(app) {
      // Once per boot, and never once stop has begun: a repeated call is a stopped one and starts nothing.
      if (proof !== undefined || stop.signal.aborted) return Promise.reject(bootStopped());
      // The database proof is called before this method yields, so a release that follows at once finds
      // the proof in flight and waits for it instead of closing the client under it.
      const running = runProof(objects, app, stop.signal);
      proof = running.then(
        () => undefined,
        () => undefined,
      );
      // Stop outranks whatever the proof answered: a success that arrived after stop began is not
      // accepted, and a probe the latch cut is not reported as a bucket fault. Otherwise the proof's own
      // error passes through unchanged.
      return running.then(
        () => {
          if (stop.signal.aborted) throw bootStopped();
        },
        (error: unknown) => {
          if (stop.signal.aborted) throw bootStopped();
          throw error;
        },
      );
    },
    release() {
      // One promise for every caller: the latch, the wait and the close each happen once.
      closing ??= closeOnce(objects, stop, proof);
      return closing;
    },
  };
}

/**
 * The one production decision about invoice PDFs (ADR-0044 §2), taken once, before the app exists.
 * Off, nothing else is read and no client is constructed. On, exactly one object client is owned for
 * the life of the process and the same revision is carried by the status, request and download routes;
 * a setting that fails refuses the boot, it never turns the pipeline off.
 *
 * @param env the environment
 * @returns the enabled boot, or `null` when the pipeline is off
 * @throws ConfigurationError when a setting is invalid or the client could not be constructed
 */
export function composeInvoicePdfs(env: NodeJS.ProcessEnv): InvoicePdfBoot | null {
  const config = readInvoicePdfApiConfig(env);
  if (config === null) return null;
  return startInvoicePdfBoot(openReadClient(config.read), config.rendererRevision);
}
