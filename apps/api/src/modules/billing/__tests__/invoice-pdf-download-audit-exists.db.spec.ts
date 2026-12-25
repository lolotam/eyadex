import { randomUUID } from "node:crypto";

import type { Database } from "@eyadex/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DATABASE } from "../../../shared/database.provider.ts";
import { financeAuditExists, writeFinanceAudit } from "../../../shared/finance-audit.ts";
import { AUTHORIZATION_INVALIDATOR, type AuthorizationInvalidator } from "../../identity/index.ts";
import { closeHarness, type Harness } from "../../identity/auth/__tests__/auth-http-harness.ts";
import { patientIn } from "../../medical/__tests__/medical-fixtures.ts";
import {
  financeClinic,
  manualInvoice,
  setPrefixes,
  type FinanceClinic,
} from "./billing-fixtures.ts";
import { openDownloadHarness } from "./invoice-pdf-download-fixtures.ts";
import { redisDbUrl } from "./invoice-pdf-status-fixtures.ts";

// The lost-commit reconciliation reads the real ledger as eyadex_app (ADR-0044 §7). No limiter is charged
// here: the URL only boots the harness, so this spec shares its index with the access-count spec.
const REDIS_URL = redisDbUrl(10);

let h: Harness;
let db: Database;
let clinicId: string;
let written: string;

const exists = (tenant: string, owner: string, id: string) =>
  db.withTenant(tenant, (tx) => financeAuditExists(tx, owner, id));

beforeAll(async () => {
  h = await openDownloadHarness({}, { REDIS_URL });
  db = h.app.get<Database>(DATABASE);
  const C: FinanceClinic = await financeClinic(
    h,
    h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR),
  );
  await setPrefixes(h, C);
  const invoice = await manualInvoice(
    h,
    C.admin.cookie,
    await patientIn(h, C, C.branchD),
    C.branchD,
  );
  clinicId = C.clinicId;
  written = randomUUID();
  // The row the private download writes: a patient-access row of an invoice, with no snapshot.
  await db.withTenant(clinicId, (tx) =>
    writeFinanceAudit(tx, {
      clinicId,
      id: written,
      actorUserId: C.admin.userId,
      action: "invoice.pdf_opened",
      entityType: "invoice",
      entityId: invoice.id,
      branchId: C.branchD,
      before: null,
      after: null,
      createdAt: new Date(),
    }),
  );
});

afterAll(() => closeHarness(h));

describe("financeAuditExists on the real ledger, as eyadex_app", () => {
  it("answers true for a row its own clinic wrote and false for an id that was never written", async () => {
    expect(await exists(clinicId, clinicId, written)).toBe(true);
    expect(await exists(clinicId, clinicId, randomUUID())).toBe(false);
  });

  it("answers false, never an error and never the row, from inside another clinic", async () => {
    const other = randomUUID();
    expect(await exists(other, other, written)).toBe(false);
    // The owning clinic named as the argument changes nothing: RLS hides the row, not the predicate.
    expect(await exists(other, clinicId, written)).toBe(false);
  });
});
