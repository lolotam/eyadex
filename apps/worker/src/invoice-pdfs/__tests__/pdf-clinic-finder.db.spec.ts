import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDatabase, sql, type Database } from "@eyadex/db";

import { PdfCauseError } from "../domain/pdf-artifact.ts";
import { PgPdfClinicFinder } from "../persistence/pg-pdf-clinic-finder.ts";
import { PDF_CLINIC_PAGE_MAX } from "../ports/pdf-clinic-finder.ts";
import { ownerOnDb, testDbUrls } from "./pdf-runtime-fixtures.ts";

let platform: Database;
const slugPrefix = `p4b3d-cf-${randomUUID().slice(0, 8)}`;
const ids = { newId: randomUUID };

function seedClinics(count: number): string[] {
  const created: string[] = [];
  const rows: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const id = randomUUID();
    created.push(id);
    const status = i % 3 === 0 ? "suspended" : "active";
    const expires =
      i % 3 === 1 ? "clock_timestamp() - interval '1 day'" : "clock_timestamp() + interval '1 day'";
    rows.push(
      `('${id}','${slugPrefix}-${i}','synthetic','synthetic','general','en','UTC','${status}',${expires},10,10,clock_timestamp(),clock_timestamp())`,
    );
  }
  if (rows.length > 0) {
    ownerOnDb(
      testDbUrls().owner,
      `INSERT INTO public.clinics (id,slug,name_ar,name_en,specialty,default_language,timezone,
         status,expires_at,max_users,max_branches,created_at,updated_at)
       VALUES ${rows.join(",")};` +
        ` INSERT INTO public.clinic_features (clinic_id,id,module,enabled,updated_at)` +
        ` VALUES ('${created[0]}','${randomUUID()}','finance',false,clock_timestamp());`,
    );
  }
  return created.sort();
}

function clearSeededClinics(): void {
  ownerOnDb(
    testDbUrls().owner,
    `DELETE FROM public.clinic_features` +
      ` WHERE clinic_id IN (SELECT id FROM public.clinics WHERE slug LIKE '${slugPrefix}-%');` +
      ` DELETE FROM public.clinics WHERE slug LIKE '${slugPrefix}-%';`,
  );
}

async function collectAll(finder: PgPdfClinicFinder): Promise<string[]> {
  const seen: string[] = [];
  let after: string | null = null;
  for (let guard = 0; guard < 100; guard += 1) {
    const page = await finder.page(after, PDF_CLINIC_PAGE_MAX);
    if (page.length === 0) break;
    seen.push(...page);
    after = page[page.length - 1]!;
  }
  return seen;
}

beforeAll(() => {
  platform = createDatabase({
    url: testDbUrls().platform,
    role: "eyadex_platform",
    ids,
    maxConnections: 2,
    transactionTimeoutMs: 4_000,
    connectTimeoutSeconds: 2,
  });
});

afterAll(async () => {
  clearSeededClinics();
  await platform.close();
});

describe("PgPdfClinicFinder", () => {
  it("A2.1 validates limit and cursor before querying the database", async () => {
    const finder = new PgPdfClinicFinder(platform);
    const spy = vi.spyOn(platform, "withNoTenant");
    try {
      for (const badLimit of [0, -1, 26, 1.5, Number.NaN]) {
        await expect(finder.page(null, badLimit)).rejects.toThrow(RangeError);
      }
      for (const badAfter of ["", "not-a-uuid", "1234"]) {
        await expect(finder.page(badAfter, 10)).rejects.toThrow(TypeError);
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("A2.1 wraps database failures in PdfCauseError('pdf_db_unavailable') preserving cause", async () => {
    const finder = new PgPdfClinicFinder(platform);
    const rawError = new Error("connection lost");
    const spy = vi.spyOn(platform, "withNoTenant").mockRejectedValueOnce(rawError);
    try {
      let caught: unknown;
      try {
        await finder.page(null, 10);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(PdfCauseError);
      const err = caught as PdfCauseError;
      expect(err.pdfCause).toBe("pdf_db_unavailable");
      expect(err.cause).toBe(rawError);
    } finally {
      spy.mockRestore();
    }
  });

  it("A2.1 discovers 0, 1, 24, 25, 26, 50, and 51 clinics in ascending UUID keyset order including suspended and expired", async () => {
    const finder = new PgPdfClinicFinder(platform);
    expect(PDF_CLINIC_PAGE_MAX).toBe(25);
    const baseIds = new Set(await collectAll(finder));

    for (const count of [0, 1, 24, 25, 26, 50, 51]) {
      clearSeededClinics();
      const seeded = seedClinics(count);
      const found = await collectAll(finder);
      const discoveredNew = found.filter((id) => !baseIds.has(id));
      expect(discoveredNew, `count=${count}`).toEqual(seeded);
      const sorted = [...found].sort();
      expect(found, `sorted-${count}`).toEqual(sorted);

      if (count === 26) {
        const beforeLast25 = found.length === 25 ? null : found[found.length - 26]!;
        const page = await finder.page(beforeLast25, 25);
        expect(page).toHaveLength(25);
        expect(await finder.page(page[24]!, 25)).toEqual([]);
      }
    }
  });

  it("A2.1 closes platform.withNoTenant before page() resolves so callers can open another transaction immediately", async () => {
    const finder = new PgPdfClinicFinder(platform);
    await finder.page(null, 1);
    const check = await platform.withNoTenant(async (tx) => {
      const result = await tx.execute(sql`SELECT 1 AS ok`);
      return result.length;
    });
    expect(check).toBe(1);
  });
});
