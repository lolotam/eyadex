import { Readable } from "node:stream";

import type { Database } from "@eyadex/db";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { DATABASE } from "../../../shared/database.provider.ts";
import { AUTHORIZATION_INVALIDATOR, type AuthorizationInvalidator } from "../../identity/index.ts";
import { patientIn } from "../../medical/__tests__/medical-fixtures.ts";
import { financeClinic, manualInvoice, setPrefixes } from "./billing-fixtures.ts";
import {
  clearDownloadRateKeys,
  createDeferred,
  createDownloadObjects,
  downloadGet,
  downloadUrl,
  openDownloadHarness,
  seedDownloadBundle,
  waitFor,
} from "./invoice-pdf-download-fixtures.ts";
import { readGeneration, redisDbUrl } from "./invoice-pdf-status-fixtures.ts";

// Guard 1 (DB): DownloadInvoicePdf.onModuleDestroy drains in-flight read before database closes.
// `invoice-pdf-download-reads.spec.ts` (line 74) already kills the `drain()` mutant at unit level;
// this DB spec pins the real Nest shutdown wiring (onModuleDestroy -> drain -> reread -> db.close).
const REDIS_URL = redisDbUrl(11);
const RENDERER = "c2-r6-db-v1";
let redis: Redis;

const closeWith = (target: NestFastifyApplication, signal: string) =>
  (target.close as (signal?: string) => Promise<void>)(signal);

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
});

beforeEach(async () => {
  await clearDownloadRateKeys(redis);
});

afterAll(async () => {
  await clearDownloadRateKeys(redis);
  await redis?.quit();
});

describe("Guard 1: DownloadInvoicePdf.onModuleDestroy drains before database closes", () => {
  it("aborts in-flight object read and settles before db closes on SIGTERM", async () => {
    const events: string[] = [];
    let abortedSeen = false;
    let rereadsOpenedAfterDrain = 0;
    let rereadsActiveAfterDrain = 0;
    const entered = createDeferred<void>();
    const gate = createDeferred<void>();
    const rereadEntered = createDeferred<void>();
    const rereadRelease = createDeferred<void>();
    const store = createDownloadObjects(async (_key, signal) => {
      signal.addEventListener("abort", () => {
        abortedSeen = true;
        events.push("aborted");
        gate.resolve();
      });
      entered.resolve();
      await gate.promise;
      return { source: new Readable({ read() {} }), storedLength: 512 };
    });
    const h = await openDownloadHarness(
      { invoicePdfDownload: { rendererRevision: RENDERER, objects: store.objects } },
      { REDIS_URL },
    );
    let closed = false;
    try {
      const inv = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
      const C = await financeClinic(h, inv);
      await setPrefixes(h, C);
      const p = await patientIn(h, C, C.branchD);
      const invoice = await manualInvoice(h, C.admin.cookie, p, C.branchD);
      const gen = await readGeneration(h.owner, RENDERER, {
        clinicId: C.clinicId,
        branchId: C.branchD,
        patientId: p,
        invoiceId: invoice.id,
      });
      await seedDownloadBundle(h.owner, {
        clinicId: C.clinicId,
        invoiceId: invoice.id,
        version: gen.version,
        revision: gen.revision,
        byteLength: 512,
      });

      const db = h.app.get<Database>(DATABASE);
      const origWithTenant = db.withTenant.bind(db);
      (db as { withTenant: typeof db.withTenant }).withTenant = (async (
        clinicId: string,
        fn: Parameters<typeof db.withTenant>[1],
      ) => {
        const afterAbort = abortedSeen;
        if (afterAbort) {
          rereadsOpenedAfterDrain += 1;
          rereadsActiveAfterDrain += 1;
          events.push("reread_started");
          rereadEntered.resolve();
        }
        try {
          if (afterAbort) await rereadRelease.promise;
          return await origWithTenant(clinicId, fn);
        } finally {
          if (afterAbort) {
            rereadsActiveAfterDrain -= 1;
            events.push("reread_settled");
          }
        }
      }) as typeof db.withTenant;
      const origClose = db.close.bind(db);
      (db as { close: () => Promise<void> }).close = async () => {
        events.push("db_close");
        return origClose();
      };

      const pending = downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie }).then(
        () => events.push("request_done"),
        () => events.push("request_done"),
      );
      await waitFor(entered.promise, "objects.get before SIGTERM");
      const closing = closeWith(h.app, "SIGTERM");
      await waitFor(rereadEntered.promise, "reread entered during drain");
      // One turn of the event loop before the database may close. What fails a drain() that does not wait
      // is the order assertion below: the reread is held until the closing has had time to pass it.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(events).not.toContain("db_close");
      rereadRelease.resolve();
      await waitFor(closing, "SIGTERM shutdown");
      closed = true;
      await waitFor(pending, "in-flight request completion");
      expect(events.indexOf("aborted")).toBeGreaterThanOrEqual(0);
      expect(events.indexOf("reread_started")).toBeGreaterThan(events.indexOf("aborted"));
      expect(events.indexOf("reread_settled")).toBeGreaterThan(events.indexOf("reread_started"));
      expect(events.indexOf("db_close")).toBeGreaterThan(events.indexOf("reread_settled"));
      expect(rereadsOpenedAfterDrain).toBeGreaterThanOrEqual(1);
      expect(rereadsActiveAfterDrain).toBe(0);
    } finally {
      gate.resolve();
      rereadRelease.resolve();
      if (!closed) await closeWith(h.app, "SIGTERM").catch(() => undefined);
      await h.owner.end({ timeout: 2 });
    }
  });
});
