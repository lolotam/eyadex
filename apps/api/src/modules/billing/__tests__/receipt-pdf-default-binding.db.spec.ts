import type { Payment } from "@eyadex/contracts/finance";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  closeHarness,
  openHarness,
  type Harness,
} from "../../identity/auth/__tests__/auth-http-harness.ts";
import { customRole, memberOn } from "../../identity/__tests__/user-fixtures.ts";
import { AUTHORIZATION_INVALIDATOR, type AuthorizationInvalidator } from "../../identity/index.ts";
import { send } from "../../appointments/__tests__/scheduling-fixtures.ts";
import {
  financeClinic,
  manualInvoice,
  namedPatient,
  pay,
  setPrefixes,
  type FinanceClinic,
} from "./billing-fixtures.ts";

// Every other receipt PDF suite injects a renderer of its own. This one injects nothing, so the route
// runs with the binding production has: a wrong default in the provider would pass all the others.
let h: Harness;
let clinic: FinanceClinic;
let viewer: Awaited<ReturnType<typeof memberOn>>;
let payment: Payment;

beforeAll(async () => {
  h = await openHarness({}, true);
  const invalidator = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  clinic = await financeClinic(h, invalidator);
  const role = await customRole(h, clinic.clinicId, ["view:payments:branch"]);
  viewer = await memberOn(h, clinic.admin, role, {
    allBranches: false,
    branchIds: [clinic.branchD],
  });
  await invalidator.clinicChanged(clinic.clinicId);
  await setPrefixes(h, clinic);
  const invoice = await manualInvoice(
    h,
    clinic.admin.cookie,
    await namedPatient(h, clinic, clinic.branchD, "مراجع تجريبي"),
    clinic.branchD,
    "10000",
  );
  const result = await pay(h, clinic.admin.cookie, invoice.id, {
    method: "knet",
    amountMinor: "4000",
    reference: "SYN-REF",
  });
  expect(result.statusCode, result.body).toBe(201);
  payment = result.json().payment as Payment;
});
afterAll(() => closeHarness(h));

describe("receipt PDF route with the binding production uses", () => {
  it("answers 503 unknown with the pdf_unavailable marker and records no open", async () => {
    const response = await send(h, viewer.cookie, "GET", `/v1/payments/${payment.id}/pdf`);
    expect(response.statusCode, response.body).toBe(503);
    expect(response.json()).toEqual({
      code: "unknown",
      message_ar: expect.any(String),
      message_en: expect.any(String),
      details: { code: "pdf_unavailable" },
    });
    expect(response.headers["content-type"]).not.toBe("application/pdf");
    expect(response.headers["content-disposition"]).toBeUndefined();
    const rows = await h.owner`SELECT id FROM audit_log
      WHERE clinic_id = ${clinic.clinicId} AND action = 'payment.pdf_opened'`;
    expect(rows).toEqual([]);
  });
});
