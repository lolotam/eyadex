import { describe, expect, it } from "vitest";
import type { Persona } from "@eyadex/contracts/session";
import type { SubscriptionInput } from "@eyadex/contracts/clinics";
import { CLINIC, clientWith, platformDetail } from "./fetch-stub";

const P: Persona = { kind: "platform_admin", clinicId: null, memberId: null };
const base = `/api/v1/platform/clinics/${CLINIC}`;
const answer = () => ({ body: platformDetail });

const sub = (over: Record<string, unknown>): SubscriptionInput =>
  ({
    status: platformDetail.status,
    expiryMode: "unchanged",
    durationMonths: 12,
    expiresOn: platformDetail.expiresAt.slice(0, 10),
    maxUsers: platformDetail.usage.users.max,
    maxBranches: platformDetail.usage.branches.max,
    ...over,
  }) as unknown as SubscriptionInput;

describe("HTTP updateSubscription intent (T03)", () => {
  it("limits-only change with 'unchanged' expiry sends PATCH /limits only and no subscription PATCH", async () => {
    const h = clientWith(answer);
    await h.api.platform.updateSubscription(P, CLINIC, sub({ maxUsers: 12 }));
    const patches = h.calls.filter((c) => c.method === "PATCH");
    expect(patches.map((c) => c.url)).toEqual([`${base}/limits`]);
    expect(patches[0]?.body).toEqual({ maxUsers: 12 });
  });

  it("status-only change with 'unchanged' expiry sends status and omits expiresAt", async () => {
    const h = clientWith(answer);
    await h.api.platform.updateSubscription(P, CLINIC, sub({ status: "suspended" }));
    const patches = h.calls.filter((c) => c.method === "PATCH");
    expect(patches.map((c) => c.url)).toEqual([`${base}/subscription`]);
    expect(patches[0]?.body).toEqual({ status: "suspended" });
    expect(patches[0]?.body).not.toHaveProperty("expiresAt");
  });

  it("explicit duration mode sends expiresAt from today at clinic local end-of-day (Asia/Kuwait)", async () => {
    const h = clientWith(answer);
    await h.api.platform.updateSubscription(
      P,
      CLINIC,
      sub({ expiryMode: "duration", durationMonths: 1 }),
    );
    const patches = h.calls.filter((c) => c.method === "PATCH");
    expect(patches.map((c) => c.url)).toEqual([`${base}/subscription`]);
    expect(patches[0]?.body).toEqual({
      status: platformDetail.status,
      expiresAt: "2026-02-28T20:59:59Z",
    });
  });

  it("explicit date mode sends expiresAt at clinic local end-of-day (Asia/Kuwait)", async () => {
    const h = clientWith(answer);
    await h.api.platform.updateSubscription(
      P,
      CLINIC,
      sub({ expiryMode: "date", expiresOn: "2027-03-15" }),
    );
    const patches = h.calls.filter((c) => c.method === "PATCH");
    expect(patches.map((c) => c.url)).toEqual([`${base}/subscription`]);
    expect(patches[0]?.body).toEqual({
      status: platformDetail.status,
      expiresAt: "2027-03-15T20:59:59Z",
    });
  });
});
