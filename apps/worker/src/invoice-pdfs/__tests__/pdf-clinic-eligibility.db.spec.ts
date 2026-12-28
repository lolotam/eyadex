import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@eyadex/db";

import { PgPdfClinicEligibility } from "../persistence/pg-pdf-clinic-eligibility.ts";
import { owner, q, urls } from "./pdf-job-fixtures.ts";
import {
  deleteFinanceFeature,
  enableFinanceFeature,
  seedPublishWorld,
  setClinicExpirySeconds,
  setClinicStatus,
} from "./pdf-publish-fixtures.ts";

let app: Database;
let eligibility: PgPdfClinicEligibility;

beforeAll(() => {
  app = createDatabase({
    url: urls().app,
    role: "eyadex_app",
    ids: { newId: randomUUID },
    transactionTimeoutMs: 20_000,
  });
  eligibility = new PgPdfClinicEligibility(app);
});

afterAll(async () => {
  await app.close();
});

function seedBareClinic(): string {
  const clinicId = randomUUID();
  const slug = `p4b3b-el-${clinicId.slice(0, 8)}`;
  owner(`INSERT INTO clinics (id,slug,name_ar,name_en,specialty,default_language,timezone,
      status,expires_at,max_users,max_branches,created_at,updated_at)
    VALUES (${q(clinicId)},${q(slug)},'synthetic','synthetic','general','en','UTC',
      'active',clock_timestamp()+interval '1 day',10,10,
      clock_timestamp(),clock_timestamp())`);
  enableFinanceFeature(clinicId, true);
  return clinicId;
}

describe("PgPdfClinicEligibility under RLS", () => {
  it.each(["active", "trial"] as const)(
    "answers eligible for a %s clinic with future expiry and finance enabled",
    async (status) => {
      const world = seedPublishWorld();
      setClinicStatus(world.clinicId, status);
      setClinicExpirySeconds(world.clinicId, 3600);
      enableFinanceFeature(world.clinicId, true);
      await expect(eligibility.eligible(world.clinicId)).resolves.toBe("eligible");
    },
  );

  it("judges a clinic with no patient, invoice or branch row by its clinic facts alone", async () => {
    const bareId = seedBareClinic();
    await expect(eligibility.eligible(bareId)).resolves.toBe("eligible");
  });

  it("answers ineligible for suspended, expired, disabled finance, missing feature row and unknown clinic", async () => {
    const suspended = seedPublishWorld();
    setClinicStatus(suspended.clinicId, "suspended");

    const expired = seedPublishWorld();
    setClinicExpirySeconds(expired.clinicId, -60);

    const disabled = seedPublishWorld();
    enableFinanceFeature(disabled.clinicId, false);

    const missingFeature = seedPublishWorld();
    deleteFinanceFeature(missingFeature.clinicId);

    await expect(eligibility.eligible(suspended.clinicId)).resolves.toBe("ineligible");
    await expect(eligibility.eligible(expired.clinicId)).resolves.toBe("ineligible");
    await expect(eligibility.eligible(disabled.clinicId)).resolves.toBe("ineligible");
    await expect(eligibility.eligible(missingFeature.clinicId)).resolves.toBe("ineligible");
    await expect(eligibility.eligible(randomUUID())).resolves.toBe("ineligible");
  });
});
