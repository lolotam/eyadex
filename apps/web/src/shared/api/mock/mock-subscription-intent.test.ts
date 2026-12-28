import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SubscriptionInput } from "@eyadex/contracts/clinics";
import { PLATFORM, api, clinicIdAt, getState, resetMockData } from "./mock-test-kit";

const NOW = new Date("2026-01-31T10:00:00Z");

const sub = (over: Record<string, unknown>): SubscriptionInput =>
  ({
    status: "active",
    expiryMode: "unchanged",
    durationMonths: 12,
    expiresOn: "2027-06-15",
    maxUsers: 10,
    maxBranches: 3,
    ...over,
  }) as unknown as SubscriptionInput;

function seedClinic() {
  const id = clinicIdAt(0);
  const clinic = getState().clinics.find((c) => c.id === id)!;
  clinic.timezone = "Asia/Kuwait";
  clinic.status = "active";
  clinic.expiresAt = "2027-06-15T20:59:59.000Z";
  clinic.maxUsers = 10;
  clinic.maxBranches = 3;
  return clinic;
}

describe("mock updateSubscription intent parity (T03)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    resetMockData();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("limits-only change with 'unchanged' expiry preserves expiresAt verbatim", async () => {
    const clinic = seedClinic();
    const beforeExpiry = clinic.expiresAt;
    await api.platform.updateSubscription(PLATFORM, clinic.id, sub({ maxUsers: 12 }));
    const after = getState().clinics.find((c) => c.id === clinic.id)!;
    expect(after.maxUsers).toBe(12);
    expect(after.status).toBe("active");
    expect(after.expiresAt).toBe(beforeExpiry);
  });

  it("status-only change with 'unchanged' expiry updates status and preserves expiresAt verbatim", async () => {
    const clinic = seedClinic();
    const beforeExpiry = clinic.expiresAt;
    await api.platform.updateSubscription(PLATFORM, clinic.id, sub({ status: "suspended" }));
    const after = getState().clinics.find((c) => c.id === clinic.id)!;
    expect(after.status).toBe("suspended");
    expect(after.expiresAt).toBe(beforeExpiry);
  });

  it("explicit duration mode sets expiresAt from today at clinic local end-of-day (Asia/Kuwait)", async () => {
    const clinic = seedClinic();
    await api.platform.updateSubscription(
      PLATFORM,
      clinic.id,
      sub({ expiryMode: "duration", durationMonths: 1 }),
    );
    const after = getState().clinics.find((c) => c.id === clinic.id)!;
    expect(Date.parse(after.expiresAt)).toBe(Date.parse("2026-02-28T20:59:59Z"));
  });

  it("explicit date mode sets expiresAt at clinic local end-of-day (Asia/Kuwait)", async () => {
    const clinic = seedClinic();
    await api.platform.updateSubscription(
      PLATFORM,
      clinic.id,
      sub({ expiryMode: "date", expiresOn: "2027-03-15" }),
    );
    const after = getState().clinics.find((c) => c.id === clinic.id)!;
    expect(Date.parse(after.expiresAt)).toBe(Date.parse("2027-03-15T20:59:59Z"));
  });
});
