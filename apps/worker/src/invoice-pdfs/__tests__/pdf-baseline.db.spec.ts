import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDatabase,
  createDispatcherOutbox,
  type Database,
  type DispatcherOutbox,
} from "@eyadex/db";
import { ConfigurationError } from "@eyadex/observability";

import { verifyPdfDatabase } from "../persistence/pg-pdf-prerequisites.ts";
import { PdfPrerequisiteError } from "../rendering/pdf-runtime-prerequisites.ts";
import { ownerOnDb, testDbUrls } from "./pdf-runtime-fixtures.ts";

let app: Database;
let platform: Database;
let dispatcher: DispatcherOutbox;
const ids = { newId: randomUUID };

beforeAll(() => {
  const urls = testDbUrls();
  app = createDatabase({
    url: urls.app,
    role: "eyadex_app",
    ids,
    maxConnections: 4,
    transactionTimeoutMs: 4_000,
    connectTimeoutSeconds: 2,
  });
  platform = createDatabase({
    url: urls.platform,
    role: "eyadex_platform",
    ids,
    maxConnections: 2,
    transactionTimeoutMs: 4_000,
    connectTimeoutSeconds: 2,
  });
  dispatcher = createDispatcherOutbox({ url: urls.dispatcher });
});

afterAll(async () => {
  await Promise.allSettled([app.close(), platform.close(), dispatcher.close()]);
});

describe("verifyPdfDatabase on migrated 0078 baseline", () => {
  it("A1.5 succeeds with real app, platform, and dispatcher LOGIN pools and leaves capacity at 0", async () => {
    const urls = testDbUrls();
    const beforeCapacity = ownerOnDb(
      urls.owner,
      "SELECT admitted FROM public.invoice_pdf_capacity;",
    );
    await expect(
      verifyPdfDatabase(app, platform, dispatcher, {
        app: urls.app,
        platform: urls.platform,
        dispatcher: urls.dispatcher,
      }),
    ).resolves.toBeUndefined();
    const afterCapacity = ownerOnDb(
      urls.owner,
      "SELECT admitted FROM public.invoice_pdf_capacity;",
    );
    expect(beforeCapacity).toBe("0");
    expect(afterCapacity).toBe("0");
  });

  it("A1.5 rejects mismatched database URLs with ConfigurationError and zero leakage", async () => {
    const urls = testDbUrls();
    const wrongUrl = urls.platform.replace(/\/([^/?]+)(\?|$)/, "/other_synthetic_db$2");
    let caught: unknown;
    try {
      await verifyPdfDatabase(app, platform, dispatcher, {
        app: urls.app,
        platform: wrongUrl,
        dispatcher: urls.dispatcher,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigurationError);
    const err = caught as ConfigurationError;
    expect(err.variables).toEqual([
      "DATABASE_URL",
      "PLATFORM_DATABASE_URL",
      "DISPATCHER_DATABASE_URL",
    ]);
    expect(err.message).not.toContain("other_synthetic_db");
    expect(err.message).not.toContain("ci-only-");
  });

  it("A1.5 rejects a wrong-role pool passed as db or platform", async () => {
    const urls = testDbUrls();
    const dbUrls = {
      app: urls.app,
      platform: urls.platform,
      dispatcher: urls.dispatcher,
    };
    let caughtDb: unknown;
    try {
      await verifyPdfDatabase(platform, platform, dispatcher, dbUrls);
    } catch (error) {
      caughtDb = error;
    }
    expect(caughtDb).toBeInstanceOf(PdfPrerequisiteError);
    expect((caughtDb as PdfPrerequisiteError).stage).toBe("database");
    expect((caughtDb as PdfPrerequisiteError).message).toBe("pdf_prerequisite_failed");

    let caughtPlatform: unknown;
    try {
      await verifyPdfDatabase(app, app, dispatcher, dbUrls);
    } catch (error) {
      caughtPlatform = error;
    }
    expect(caughtPlatform).toBeInstanceOf(PdfPrerequisiteError);
    expect((caughtPlatform as PdfPrerequisiteError).stage).toBe("database");
    expect((caughtPlatform as PdfPrerequisiteError).message).toBe("pdf_prerequisite_failed");
  });
});
