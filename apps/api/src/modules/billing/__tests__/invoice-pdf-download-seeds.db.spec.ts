import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { closeHarness, type Harness } from "../../identity/auth/__tests__/auth-http-harness.ts";
import { customRole, memberOn } from "../../identity/__tests__/user-fixtures.ts";
import { AUTHORIZATION_INVALIDATOR, type AuthorizationInvalidator } from "../../identity/index.ts";
import { patientIn } from "../../medical/__tests__/medical-fixtures.ts";
import {
  financeClinic,
  manualInvoice,
  serviceAppointment,
  setPrefixes,
  type FinanceClinic,
} from "./billing-fixtures.ts";
import {
  deleteMembershipBranch,
  deleteRolePermissions,
  setBranchActive,
  setClinicExpiresAt,
  setClinicStatus,
  setMembershipRole,
  setMembershipStatus,
  setRoleActive,
} from "./invoice-pdf-download-access-seeds.ts";
import { openDownloadHarness, seedDownloadBundle } from "./invoice-pdf-download-fixtures.ts";
import {
  bumpInvoiceVersion,
  bumpTrackedRevision,
  cancelAppointment,
  expireRunningLease,
  insertDraftVisit,
  seedSecondAttemptBundle,
  setArtifactState,
  setInvoiceNumber,
  shiftBundleExpiry,
  supersedeJob,
  voidInvoiceDirectly,
} from "./invoice-pdf-download-seeds.ts";
import { clearInvoiceJobs, readGeneration, seedJob } from "./invoice-pdf-status-fixtures.ts";

// Rule 2: permanent spec proving every state-changing seed helper is lawful against PostgreSQL 18.
let h: Harness;
let C: FinanceClinic;
let patientId: string;
let invoice: { id: string; number: string };

beforeAll(async () => {
  h = await openDownloadHarness({}, {});
  const inv = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, inv);
  await setPrefixes(h, C);
  patientId = await patientIn(h, C, C.branchD);
  invoice = await manualInvoice(h, C.admin.cookie, patientId, C.branchD);
});

afterAll(() => closeHarness(h));

describe("invoice PDF download seed helpers (Rule 2)", () => {
  it("proves ledger, revision, invoice, appointment, and visit helpers", async () => {
    await bumpTrackedRevision(h.owner, "patient", { clinicId: C.clinicId, patientId });
    await bumpTrackedRevision(h.owner, "clinic", { clinicId: C.clinicId });
    await bumpTrackedRevision(h.owner, "branch", { clinicId: C.clinicId, branchId: C.branchD });

    const gen = await readGeneration(h.owner, "seed-v1", {
      clinicId: C.clinicId,
      branchId: C.branchD,
      patientId,
      invoiceId: invoice.id,
    });
    const b1 = await seedDownloadBundle(h.owner, {
      clinicId: C.clinicId,
      invoiceId: invoice.id,
      version: gen.version,
      revision: gen.revision,
    });
    const skew = await shiftBundleExpiry(h.owner, C.clinicId, b1.jobId, b1.artifactId, 0, -1);
    expect(skew.mirrored).toBe(false);
    const past = await shiftBundleExpiry(h.owner, C.clinicId, b1.jobId, b1.artifactId, -90_000, 0);
    expect(past.mirrored).toBe(true);
    expect(past.future).toBe(false);
    await setArtifactState(h.owner, C.clinicId, b1.artifactId, "deleting");
    await supersedeJob(h.owner, C.clinicId, b1.jobId);
    await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);

    const b2 = await seedSecondAttemptBundle(h.owner, {
      clinicId: C.clinicId,
      invoiceId: invoice.id,
      version: gen.version,
      revision: gen.revision,
    });
    await setArtifactState(h.owner, C.clinicId, b2.artifactId, "expired");
    await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);

    const runningId = await seedJob(h.owner, {
      clinicId: C.clinicId,
      invoiceId: invoice.id,
      version: gen.version,
      revision: gen.revision,
      status: "running",
    });
    await expireRunningLease(h.owner, C.clinicId, runningId);
    await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);

    const aptId = await serviceAppointment(h, C, patientId, "09:00", "arrived");
    await cancelAppointment(h.owner, C.clinicId, aptId);
    await insertDraftVisit(h.owner, C.clinicId, C.branchD, patientId, C.doctor.memberId);

    const vInv = await manualInvoice(h, C.admin.cookie, patientId, C.branchD);
    await bumpInvoiceVersion(h.owner, C.clinicId, vInv.id, 1);
    await bumpInvoiceVersion(h.owner, C.clinicId, vInv.id, -1);
    await setInvoiceNumber(h.owner, C.clinicId, vInv.id, "SLMD-2026-999998");
    await voidInvoiceDirectly(h.owner, C.clinicId, vInv.id);
  });

  it("proves membership, role, branch, and clinic access helpers", async () => {
    const roleId = await customRole(h, C.clinicId, ["view:invoices:branch"]);
    const altRole = await customRole(h, C.clinicId, []);
    const member = await memberOn(h, C.admin, roleId, {
      allBranches: false,
      branchIds: [C.branchD],
    });
    await setMembershipStatus(h.owner, C.clinicId, member.memberId, "deactivated");
    await setMembershipStatus(h.owner, C.clinicId, member.memberId, "active");
    await setMembershipRole(h.owner, C.clinicId, member.memberId, altRole);
    await setRoleActive(h.owner, C.clinicId, roleId, false);
    await deleteRolePermissions(h.owner, C.clinicId, roleId);
    await deleteMembershipBranch(h.owner, C.clinicId, member.memberId, C.branchD);
    await setBranchActive(h.owner, C.clinicId, C.branchD, false);
    await setBranchActive(h.owner, C.clinicId, C.branchD, true);
    await setClinicStatus(h.owner, C.clinicId, "suspended");
    await setClinicStatus(h.owner, C.clinicId, "active");
    await setClinicExpiresAt(h.owner, C.clinicId, "clock_timestamp() - interval '1 second'", false);
    await setClinicExpiresAt(h.owner, C.clinicId, "clock_timestamp() + interval '30 days'", true);
  });
});
