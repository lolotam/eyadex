import { describe, expect, it } from "vitest";

import { parseMailProviderTest } from "../domain/test-event.ts";

const legacy = {
  clinicId: "0192aaaa-0000-7000-8000-000000000001",
  providerId: "0192aaaa-0000-7000-8000-000000000002",
  providerVersion: 1,
  actorUserId: "0192aaaa-0000-7000-8000-000000000003",
};

describe("pending mail provider test event compatibility", () => {
  it("accepts a pre-slot event as a primary test", () => {
    expect(parseMailProviderTest(legacy, legacy.clinicId)).toEqual({
      ...legacy,
      slot: "primary",
    });
  });

  it("preserves an explicitly requested fallback", () => {
    expect(parseMailProviderTest({ ...legacy, slot: "fallback" }, legacy.clinicId)).toEqual({
      ...legacy,
      slot: "fallback",
    });
  });

  it.each([null, "other", "", 1])("rejects an explicitly invalid slot %j", (slot) => {
    expect(parseMailProviderTest({ ...legacy, slot }, legacy.clinicId)).toBeNull();
  });

  it("still rejects an event assigned to another clinic", () => {
    expect(parseMailProviderTest(legacy, legacy.providerId)).toBeNull();
  });
});

describe("provider version integer compatibility", () => {
  const MAX_SAFE = Number.MAX_SAFE_INTEGER;
  const ABOVE_SAFE = MAX_SAFE + 1;
  const HUGE = 1e20;
  const CLINIC = "00000000-0000-0000-0000-000000000001";

  it("keeps a worker provider version that is not a safe integer", () => {
    expect(
      parseMailProviderTest(
        {
          clinicId: CLINIC,
          providerId: CLINIC,
          providerVersion: HUGE,
          actorUserId: CLINIC,
        },
        CLINIC,
      ),
    ).toEqual({
      clinicId: CLINIC,
      providerId: CLINIC,
      slot: "primary",
      providerVersion: HUGE,
      actorUserId: CLINIC,
    });
  });

  it("rejects a fractional provider version and keeps a safe integer", () => {
    expect(
      parseMailProviderTest(
        {
          clinicId: CLINIC,
          providerId: CLINIC,
          providerVersion: 1.5,
          actorUserId: CLINIC,
        },
        CLINIC,
      ),
    ).toBeNull();
    expect(
      parseMailProviderTest(
        {
          clinicId: CLINIC,
          providerId: CLINIC,
          providerVersion: ABOVE_SAFE,
          actorUserId: CLINIC,
        },
        CLINIC,
      )?.providerVersion,
    ).toBe(ABOVE_SAFE);
  });
});
