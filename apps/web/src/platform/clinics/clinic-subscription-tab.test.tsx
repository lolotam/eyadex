import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClinicDetail } from "@eyadex/contracts/clinics";
import { ar } from "@/shared/i18n/ar";
import { I18nProvider } from "@/shared/i18n/i18n-provider";
import { ClinicSubscriptionTab } from "./clinic-subscription-tab";

const updateSubscription = vi.hoisted(() => vi.fn());
vi.mock("@/shared/api/api-provider", () => ({
  useApi: () => ({ platform: { updateSubscription } }),
}));
vi.mock("@/shared/persona/persona-provider", () => ({
  usePersona: () => ({ persona: { kind: "platform_admin", clinicId: null, memberId: null } }),
}));

const clinic: ClinicDetail = {
  id: "0190a000-0000-7000-8000-000000000001",
  slug: "intent-clinic",
  nameAr: "عيادة اختبار",
  nameEn: "Intent Clinic",
  specialty: "general",
  defaultLanguage: "ar",
  timezone: "Asia/Kuwait",
  status: "active",
  expiresAt: "2027-06-15T20:59:59Z",
  maxUsers: 10,
  maxBranches: 3,
  usersCount: 2,
  branchesCount: 1,
  createdAt: "2026-01-01T00:00:00Z",
  features: { patients: true, appointments: false, medical: false, finance: false },
};

beforeEach(() => {
  updateSubscription.mockReset().mockResolvedValue(undefined);
});
afterEach(cleanup);

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <I18nProvider manageDocument={false}>
        <ClinicSubscriptionTab clinic={clinic} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe("ClinicSubscriptionTab expiry intent (T03)", () => {
  it("defaults to keeping the current expiry ('unchanged') when saving limits only", async () => {
    mount();
    const maxUsers = screen.getByLabelText(ar.clinics.subscription.maxUsers);
    fireEvent.change(maxUsers, { target: { value: "12" } });
    fireEvent.click(screen.getByRole("button", { name: ar.common.save }));

    await waitFor(() => expect(updateSubscription).toHaveBeenCalledTimes(1));
    expect(updateSubscription).toHaveBeenCalledWith(
      { kind: "platform_admin", clinicId: null, memberId: null },
      clinic.id,
      expect.objectContaining({
        status: "active",
        expiryMode: "unchanged",
        maxUsers: 12,
        maxBranches: 3,
      }),
    );
  });

  it("sends explicit duration mode when the operator chooses duration", async () => {
    mount();
    fireEvent.click(screen.getByLabelText(ar.clinics.subscription.byDuration));
    const months = screen.getByLabelText(ar.clinics.subscription.durationMonths);
    fireEvent.change(months, { target: { value: "6" } });
    fireEvent.click(screen.getByRole("button", { name: ar.common.save }));

    await waitFor(() => expect(updateSubscription).toHaveBeenCalledTimes(1));
    expect(updateSubscription).toHaveBeenCalledWith(
      { kind: "platform_admin", clinicId: null, memberId: null },
      clinic.id,
      expect.objectContaining({
        expiryMode: "duration",
        durationMonths: 6,
      }),
    );
  });

  it("sends explicit date mode when the operator chooses a calendar date", async () => {
    mount();
    fireEvent.click(screen.getByLabelText(ar.clinics.subscription.byDate));
    const dateInput = screen.getByLabelText(ar.clinics.subscription.expiresOn);
    fireEvent.change(dateInput, { target: { value: "2028-03-15" } });
    fireEvent.click(screen.getByRole("button", { name: ar.common.save }));

    await waitFor(() => expect(updateSubscription).toHaveBeenCalledTimes(1));
    expect(updateSubscription).toHaveBeenCalledWith(
      { kind: "platform_admin", clinicId: null, memberId: null },
      clinic.id,
      expect.objectContaining({
        expiryMode: "date",
        expiresOn: "2028-03-15",
      }),
    );
  });
});
