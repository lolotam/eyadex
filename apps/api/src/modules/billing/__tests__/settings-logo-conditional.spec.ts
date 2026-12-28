import type { Database, Tx } from "@eyadex/db";
import { describe, expect, it } from "vitest";

import { BlobStoreAnswerError, type BlobStore } from "../../../shared/blob/blob-store.ts";
import type { BillingActor } from "../domain/billing-actor.ts";
import { ClinicFinanceSettings } from "../use-cases/settings/settings.ts";
import { sqlTextOf } from "./invoice-pdf-request-fixtures.ts";

// Logo immutability wired into the use case (docs/specs/invoice-pdf-storage-and-activation.md
// §3.4 proof 7): setLogo must opt in to the create-only put, and when the store refuses the
// upload the clinic row stays where it is — no setLogoKey, no audit, no settings read. The fake
// store mirrors the real contract: a conditional put of an existing key answers 412 and keeps
// the stored bytes, so a refusal can only come from a real opt-in.

const CLINIC = "clinic-1";
const LOGO_ID = "logo-id-1";
const keyFor = (id: string): string => `clinic/${CLINIC}/logo/${id}`;

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("a tiny synthetic png"),
]);

const ACTOR: BillingActor = {
  clinicId: CLINIC,
  userId: "user-1",
  membershipId: "member-1",
  permissions: ["update:clinic_settings:clinic"],
  member: { all: true },
};

class ContractBlobs implements BlobStore {
  readonly #blobs = new Map<string, Buffer>();
  readonly puts: { key: string; bytes: Buffer; options: unknown }[] = [];

  put(key: string, bytes: Buffer, options?: { readonly onlyIfAbsent: true }): Promise<void> {
    this.puts.push({ key, bytes: Buffer.from(bytes), options });
    if (options?.onlyIfAbsent === true && this.#blobs.has(key)) {
      return Promise.reject(new BlobStoreAnswerError("upload", "status 412"));
    }
    this.#blobs.set(key, Buffer.from(bytes));
    return Promise.resolve();
  }

  get(key: string): Promise<Buffer> {
    const bytes = this.#blobs.get(key);
    if (bytes === undefined) return Promise.reject(new Error("blob not found"));
    return Promise.resolve(Buffer.from(bytes));
  }
}

const setup = (): { settings: ClinicFinanceSettings; blobs: ContractBlobs; calls: string[] } => {
  const blobs = new ContractBlobs();
  const calls: string[] = [];
  const exec = async (query: unknown): Promise<unknown> => {
    const text = sqlTextOf(query);
    if (/UPDATE clinics SET logo_blob_key/i.test(text)) {
      calls.push("setLogoKey");
      return [];
    }
    if (/INSERT INTO audit_log/i.test(text)) {
      calls.push("audit");
      return [];
    }
    if (/SELECT currency, currency_exponent, tax_rate_bp/i.test(text)) {
      calls.push("readSettings");
      return [
        {
          currency: "KWD",
          currency_exponent: 3,
          tax_rate_bp: 0,
          commercial_reg_no: null,
          logo_blob_key: keyFor(LOGO_ID),
        },
      ];
    }
    if (/FROM clinic_payment_methods/i.test(text)) {
      calls.push("paymentMethods");
      return [];
    }
    throw new Error(`unexpected query: ${text}`);
  };
  const db = {
    withTenant: (clinicId: string, run: (tx: Tx) => Promise<unknown>) => {
      calls.push(`withTenant:${clinicId}`);
      return run({ execute: exec } as unknown as Tx);
    },
  } as unknown as Database;
  const settings = new ClinicFinanceSettings({
    db,
    clock: { now: () => new Date(0) },
    ids: { newId: () => LOGO_ID },
    blobs,
  });
  return { settings, blobs, calls };
};

describe("ClinicFinanceSettings.setLogo create-only upload", () => {
  it("opts in: the upload reaches the store as a conditional put", async () => {
    const { settings, blobs } = setup();

    await settings.setLogo(ACTOR, PNG);

    expect(blobs.puts).toEqual([
      { key: keyFor(LOGO_ID), bytes: PNG, options: { onlyIfAbsent: true } },
    ]);
  });

  it("a refused conditional put keeps the stored bytes and does no database work", async () => {
    const { settings, blobs, calls } = setup();
    const original = Buffer.from("the stored logo");
    await blobs.put(keyFor(LOGO_ID), original);

    const caught = await settings.setLogo(ACTOR, PNG).then(
      () => null,
      (error: unknown) => error,
    );

    expect(caught).toBeInstanceOf(BlobStoreAnswerError);
    const error = caught as BlobStoreAnswerError;
    expect(error.operation).toBe("upload");
    expect(error.detail).toBe("status 412");
    expect(calls).toEqual([]);
    expect((await blobs.get(keyFor(LOGO_ID))).equals(original)).toBe(true);
  });

  it("a fresh key uploads first, then writes the clinic row", async () => {
    const { settings, blobs, calls } = setup();

    const saved = await settings.setLogo(ACTOR, PNG);

    expect(blobs.puts).toEqual([
      { key: keyFor(LOGO_ID), bytes: PNG, options: { onlyIfAbsent: true } },
    ]);
    expect(calls).toEqual([
      `withTenant:${CLINIC}`,
      "setLogoKey",
      "audit",
      "readSettings",
      "paymentMethods",
    ]);
    expect(saved.hasLogo).toBe(true);
  });
});
