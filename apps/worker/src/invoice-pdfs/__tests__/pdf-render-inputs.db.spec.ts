import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { invoiceSchema } from "@eyadex/contracts/finance";
import { createDatabase, type Database, type Tx } from "@eyadex/db";
import { invoicePdfModel } from "@eyadex/invoice-pdf";

import { PgPdfRenderInputs } from "../persistence/pg-pdf-render-inputs.ts";
import type { PdfRenderInputsAnswer, PdfRenderSnapshot } from "../ports/pdf-render-inputs.ts";
import { owner, q, urls } from "./pdf-job-fixtures.ts";
import {
  ACTIVE_LINES,
  ARCHIVED_LINE_DESCRIPTION_EN,
  FACTS,
  RENDER_REVISION,
  holdInvoiceLock,
  invoiceFacts,
  moveBranchRevision,
  moveClinicRevision,
  moveInvoiceVersion,
  movePatientRevision,
  renderRevisionNow,
  seedRenderWorld,
  seededLines,
} from "./pdf-render-fixtures.ts";

let app: Database;
let inputs: PgPdfRenderInputs;

beforeAll(() => {
  app = createDatabase({
    url: urls().app,
    role: "eyadex_app",
    ids: { newId: randomUUID },
    transactionTimeoutMs: 20_000,
  });
  inputs = new PgPdfRenderInputs(app);
});

afterAll(async () => {
  await app.close();
});

function ready(answer: PdfRenderInputsAnswer): PdfRenderSnapshot {
  expect(answer.kind).toBe("ready");
  if (answer.kind !== "ready") throw new Error("expected a ready render snapshot");
  return answer.snapshot;
}

/**
 * Counts the statements a tenant callback issues. Two statements inside one tenant transaction
 * would each take their own READ COMMITTED snapshot and could mix two committed versions, so the
 * reader's one-statement rule needs a guard of its own.
 */
function countingDatabase(base: Database): { database: Database; statements: () => number } {
  let statements = 0;
  const database = {
    ...base,
    withTenant: (clinicId: string, fn: (tx: Tx) => Promise<unknown>) =>
      base.withTenant(clinicId, async (tx) => {
        let issued = 0;
        const counted = new Proxy(tx, {
          get(target, property, receiver) {
            if (property !== "execute") return Reflect.get(target, property, receiver);
            const original = Reflect.get(target, property, receiver) as (value: unknown) => unknown;
            return (query: unknown) => {
              issued += 1;
              return original.call(target, query);
            };
          },
        });
        try {
          return await fn(counted);
        } finally {
          statements = issued;
        }
      }),
  } as unknown as Database;
  return { database, statements: () => statements };
}

describe("PDF render inputs under RLS", () => {
  it("answers a ready snapshot at the leased version and revisions", async () => {
    const world = seedRenderWorld();
    const snapshot = ready(await inputs.read(world.clinicId, world.invoiceId, 1, RENDER_REVISION));
    const invoice = invoiceSchema.parse(snapshot.invoice);
    expect(invoice).toEqual(snapshot.invoice);
    expect(invoice).toMatchObject({
      id: world.invoiceId,
      number: FACTS.invoiceNumber,
      status: "issued",
      source: "manual",
      sourceId: null,
      branchId: world.branchId,
      branchNameAr: FACTS.branchAr,
      branchNameEn: FACTS.branchEn,
      patientId: world.patientId,
      issuedAt: FACTS.issuedAt,
      currency: "KWD",
      currencyExponent: 3,
      subtotalMinor: FACTS.subtotalMinor,
      discountMinor: FACTS.discountMinor,
      taxRateBp: FACTS.taxRateBp,
      taxMinor: FACTS.taxMinor,
      totalMinor: FACTS.totalMinor,
      invoiceDiscount: FACTS.invoiceDiscount,
      voidReason: null,
      voidedAt: null,
      version: 1,
    });
    expect(invoice.lines).toEqual(
      ACTIVE_LINES.map((line) => ({
        ...line,
        kind: "service",
        serviceId: world.serviceId,
        providerId: null,
      })),
    );
    expect(snapshot.header).toEqual({
      clinicAr: FACTS.clinicAr,
      clinicEn: FACTS.clinicEn,
      timezone: FACTS.timezone,
      address: FACTS.address,
      phone: FACTS.phone,
      commercialRegNo: FACTS.commercialRegNo,
    });
    expect(snapshot.patientName).toBe(FACTS.patientName);
    expect(snapshot.logoKey).toBe(FACTS.logoKey);
    // The snapshot is render-ready: the model builder accepts it without any further reading.
    expect(() =>
      invoicePdfModel(snapshot.invoice, snapshot.header, snapshot.patientName),
    ).not.toThrow();
  });

  it("keeps the lines in position order and leaves the archived line out", async () => {
    const world = seedRenderWorld();
    expect(seededLines(world.clinicId, world.invoiceId)).toEqual([
      { position: 0, descriptionEn: ACTIVE_LINES[0].descriptionEn, archived: false },
      { position: 1, descriptionEn: ACTIVE_LINES[1].descriptionEn, archived: false },
      { position: 2, descriptionEn: ARCHIVED_LINE_DESCRIPTION_EN, archived: true },
    ]);
    const snapshot = ready(await inputs.read(world.clinicId, world.invoiceId, 1, RENDER_REVISION));
    expect(snapshot.invoice.lines.map((line) => line.position)).toEqual([0, 1]);
    expect(snapshot.invoice.lines.map((line) => line.descriptionEn)).toEqual([
      ACTIVE_LINES[0].descriptionEn,
      ACTIVE_LINES[1].descriptionEn,
    ]);
    expect(JSON.stringify(snapshot.invoice.lines)).not.toContain(ARCHIVED_LINE_DESCRIPTION_EN);
  });

  it("answers stale when the invoice version moved", async () => {
    const world = seedRenderWorld();
    moveInvoiceVersion(world.clinicId, world.invoiceId, 2);
    expect(invoiceFacts(world.clinicId, world.invoiceId)?.version).toBe(2);
    await expect(inputs.read(world.clinicId, world.invoiceId, 1, RENDER_REVISION)).resolves.toEqual(
      { kind: "stale" },
    );
  });

  it.each([{ moved: "clinic" }, { moved: "branch" }, { moved: "patient" }])(
    "answers stale when the $moved display revision moved",
    async ({ moved }) => {
      const world = seedRenderWorld();
      if (moved === "clinic") moveClinicRevision(world.clinicId);
      else if (moved === "branch") moveBranchRevision(world.clinicId, world.branchId);
      else movePatientRevision(world.clinicId, world.patientId);
      expect(invoiceFacts(world.clinicId, world.invoiceId)?.version).toBe(1);
      await expect(
        inputs.read(world.clinicId, world.invoiceId, 1, RENDER_REVISION),
      ).resolves.toEqual({ kind: "stale" });
      // The same row under the revisions that moved is live again: the guard is the revision itself.
      const fresh = await inputs.read(world.clinicId, world.invoiceId, 1, renderRevisionNow(world));
      expect(ready(fresh).invoice.id).toBe(world.invoiceId);
    },
  );

  it("answers stale for another clinic's invoice", async () => {
    const world = seedRenderWorld();
    expect(invoiceFacts(world.otherClinicId, world.otherInvoiceId)?.status).toBe("issued");
    await expect(
      inputs.read(world.clinicId, world.otherInvoiceId, 1, RENDER_REVISION),
    ).resolves.toEqual({ kind: "stale" });
    const own = await inputs.read(world.otherClinicId, world.otherInvoiceId, 1, RENDER_REVISION);
    expect(ready(own).invoice.id).toBe(world.otherInvoiceId);
  });

  it("answers a void invoice with its void reason and date", async () => {
    const world = seedRenderWorld();
    const snapshot = ready(
      await inputs.read(world.clinicId, world.voidInvoiceId, 1, RENDER_REVISION),
    );
    const invoice = invoiceSchema.parse(snapshot.invoice);
    expect(invoice).toMatchObject({
      number: FACTS.voidNumber,
      status: "void",
      voidReason: FACTS.voidReason,
      voidedAt: FACTS.voidedAt,
      version: 1,
    });
    expect(invoice.lines).toHaveLength(1);
  });

  it("takes no row lock, opens one tenant transaction and issues one statement", async () => {
    const world = seedRenderWorld();
    const hold = holdInvoiceLock(world.clinicId, world.invoiceId);
    await hold.ready;
    const withTenant = vi.spyOn(app, "withTenant");
    const counted = countingDatabase(app);
    try {
      const snapshot = ready(
        await new PgPdfRenderInputs(counted.database).read(
          world.clinicId,
          world.invoiceId,
          1,
          RENDER_REVISION,
        ),
      );
      expect(snapshot.invoice.id).toBe(world.invoiceId);
      // Still inside the holder's uncommitted transaction: the read never waited for the row lock.
      expect(hold.stillHeld()).toBe(true);
      expect(withTenant).toHaveBeenCalledTimes(1);
      expect(withTenant).toHaveBeenCalledWith(world.clinicId, expect.any(Function));
      expect(counted.statements()).toBe(1);
    } finally {
      withTenant.mockRestore();
      hold.stop();
      await hold.done.catch(() => undefined);
    }
  });

  it("rejects a malformed render revision instead of throwing synchronously", async () => {
    const world = seedRenderWorld();
    // A synchronous throw here would escape the test body before any handler exists.
    const pending = inputs.read(world.clinicId, world.invoiceId, 1, "typst:1:1");
    expect(pending).toBeInstanceOf(Promise);
    await expect(pending).rejects.toBeInstanceOf(TypeError);
  });

  it("answers an invoice whose every line is archived with an empty line list", async () => {
    const world = seedRenderWorld();
    owner(`UPDATE invoice_lines SET archived_at=clock_timestamp()
      WHERE clinic_id=${q(world.clinicId)} AND invoice_id=${q(world.voidInvoiceId)}`);
    const snapshot = ready(
      await inputs.read(world.clinicId, world.voidInvoiceId, 1, RENDER_REVISION),
    );
    expect(snapshot.invoice.lines).toEqual([]);
    expect(invoiceSchema.parse(snapshot.invoice).lines).toEqual([]);
  });

  it("keeps a null header contact and a null logo key null", async () => {
    const world = seedRenderWorld();
    owner(`UPDATE clinics SET commercial_reg_no=NULL,logo_blob_key=NULL WHERE id=${q(world.clinicId)};
      UPDATE branches SET address=NULL,phone=NULL
      WHERE clinic_id=${q(world.clinicId)} AND id=${q(world.branchId)}`);
    const snapshot = ready(
      await inputs.read(world.clinicId, world.invoiceId, 1, renderRevisionNow(world)),
    );
    expect(snapshot.header).toMatchObject({
      address: null,
      phone: null,
      commercialRegNo: null,
    });
    expect(snapshot.logoKey).toBeNull();
  });

  it("reads no patient data beyond the display name", async () => {
    const world = seedRenderWorld();
    const snapshot = ready(await inputs.read(world.clinicId, world.invoiceId, 1, RENDER_REVISION));
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain(FACTS.patientPhone);
    expect(serialized).not.toContain(FACTS.civilIdEnc);
    expect(serialized).not.toContain(FACTS.civilIdHmac);
    expect(serialized).not.toContain('"0000"');
    // The file number is a plain integer (0019), so its absence is asserted by name, not by value.
    expect(serialized).not.toContain("file_number");
    expect(serialized).not.toContain("fileNumber");
    expect(snapshot.invoice).not.toHaveProperty("settlement");
    expect(snapshot.invoice).not.toHaveProperty("patientName");
    expect(Object.keys(snapshot).sort()).toEqual(["header", "invoice", "logoKey", "patientName"]);
    expect(Object.keys(snapshot.header).sort()).toEqual([
      "address",
      "clinicAr",
      "clinicEn",
      "commercialRegNo",
      "phone",
      "timezone",
    ]);
  });
});
