import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDispatcherOutbox, type DispatcherOutbox } from "@eyadex/db";

import {
  cancelSyntheticActiveJobs,
  dispatcherUrl,
  owner,
  q,
  seedPurgeClinic,
  seedTerminalChains,
  startDispatcherSimpleQuery,
  survivingIds,
  waitForBlockedQuery,
} from "./pdf-purge-fixtures.ts";
import { startInteractiveOwner } from "./pdf-lock-fixtures.ts";

let outbox: DispatcherOutbox;

beforeAll(() => {
  outbox = createDispatcherOutbox({ url: dispatcherUrl(), maxConnections: 1 });
});

beforeEach(cancelSyntheticActiveJobs);

afterAll(async () => {
  cancelSyntheticActiveJobs();
  await outbox.close();
});

const ageSql = (table: string, clinicId: string, id: string, expr: string) =>
  `UPDATE ${table} SET ${expr} WHERE clinic_id=${q(clinicId)} AND id=${q(id)};`;

describe("invoice PDF purge retention clocks (A10)", () => {
  it("keeps equality at seven days on each clock", async () => {
    const { clinicId, invoiceId } = seedPurgeClinic();
    const old = "statement_timestamp() - interval '10 days'";

    // Four independent groups: artifact deleted_at, upload deleted_at, upload terminal_at,
    // and terminal job updated_at. Each tests -1us (removed), exact (kept), +1us (kept).
    const artBefore = seedTerminalChains(clinicId, invoiceId, [
      { jobUpdatedAt: old, uploadState: "deleted", artifactState: "deleted" },
    ])[0]!;
    const artEqual = seedTerminalChains(clinicId, invoiceId, [
      { jobUpdatedAt: old, uploadState: "deleted", artifactState: "deleted" },
    ])[0]!;
    const artAfter = seedTerminalChains(clinicId, invoiceId, [
      { jobUpdatedAt: old, uploadState: "deleted", artifactState: "deleted" },
    ])[0]!;

    const upDelBefore = seedTerminalChains(clinicId, invoiceId, [
      { jobUpdatedAt: old, uploadState: "deleted", withArtifact: false },
    ])[0]!;
    const upDelEqual = seedTerminalChains(clinicId, invoiceId, [
      { jobUpdatedAt: old, uploadState: "deleted", withArtifact: false },
    ])[0]!;
    const upDelAfter = seedTerminalChains(clinicId, invoiceId, [
      { jobUpdatedAt: old, uploadState: "deleted", withArtifact: false },
    ])[0]!;

    const upTermBefore = seedTerminalChains(clinicId, invoiceId, [
      { jobUpdatedAt: old, uploadState: "deleted", withArtifact: false },
    ])[0]!;
    const upTermEqual = seedTerminalChains(clinicId, invoiceId, [
      { jobUpdatedAt: old, uploadState: "deleted", withArtifact: false },
    ])[0]!;
    const upTermAfter = seedTerminalChains(clinicId, invoiceId, [
      { jobUpdatedAt: old, uploadState: "deleted", withArtifact: false },
    ])[0]!;
    const upTermNull = seedTerminalChains(clinicId, invoiceId, [
      {
        jobUpdatedAt: old,
        uploadState: "deleted",
        withArtifact: false,
        uploadTerminalAt: null,
      },
    ])[0]!;

    const jobBefore = seedTerminalChains(clinicId, invoiceId, [
      { jobUpdatedAt: old, withUpload: false, withArtifact: false },
    ])[0]!;
    const jobEqual = seedTerminalChains(clinicId, invoiceId, [
      { jobUpdatedAt: old, withUpload: false, withArtifact: false },
    ])[0]!;
    const jobAfter = seedTerminalChains(clinicId, invoiceId, [
      { jobUpdatedAt: old, withUpload: false, withArtifact: false },
    ])[0]!;

    // Direct proof: hold a single simple-query dispatcher transaction behind an advisory lock so
    // the purge runs with the exact observed `pg_stat_activity.query_start` as `statement_timestamp()`.
    const lockKey = 924_001 + Math.floor(Math.random() * 100_000);
    const appName = `p4b3c-eq-${randomUUID().slice(0, 12)}`;
    const holder = startInteractiveOwner(
      `SET TimeZone = 'UTC'; BEGIN; SELECT pg_advisory_xact_lock(${lockKey});`,
    );
    try {
      await holder.ready;
      const simple = startDispatcherSimpleQuery(
        appName,
        `BEGIN ISOLATION LEVEL READ COMMITTED; ` +
          `SELECT set_config('app.clinic_id', ${q(clinicId)}, true); ` +
          `SELECT pg_advisory_xact_lock_shared(${lockKey}); ` +
          `SELECT statement_timestamp()::text, public.purge_invoice_pdf_evidence(); ` +
          `COMMIT;`,
      );
      try {
        const { queryStart } = await waitForBlockedQuery(appName);
        const ts = `${q(queryStart)}::timestamptz`;
        const before = `${ts} - interval '7 days' - interval '1 microsecond'`;
        const equal = `${ts} - interval '7 days'`;
        const after = `${ts} - interval '7 days' + interval '1 microsecond'`;

        owner(
          [
            "SET LOCAL session_replication_role = replica;",
            ageSql(
              "invoice_pdf_artifacts",
              clinicId,
              artBefore.artifactId!,
              `deleted_at=${before}`,
            ),
            ageSql("invoice_pdf_artifacts", clinicId, artEqual.artifactId!, `deleted_at=${equal}`),
            ageSql("invoice_pdf_artifacts", clinicId, artAfter.artifactId!, `deleted_at=${after}`),
            ageSql(
              "invoice_pdf_upload_attempts",
              clinicId,
              upDelBefore.uploadId!,
              `deleted_at=${before}`,
            ),
            ageSql(
              "invoice_pdf_upload_attempts",
              clinicId,
              upDelEqual.uploadId!,
              `deleted_at=${equal}`,
            ),
            ageSql(
              "invoice_pdf_upload_attempts",
              clinicId,
              upDelAfter.uploadId!,
              `deleted_at=${after}`,
            ),
            ageSql(
              "invoice_pdf_upload_attempts",
              clinicId,
              upTermBefore.uploadId!,
              `terminal_at=${before}`,
            ),
            ageSql(
              "invoice_pdf_upload_attempts",
              clinicId,
              upTermEqual.uploadId!,
              `terminal_at=${equal}`,
            ),
            ageSql(
              "invoice_pdf_upload_attempts",
              clinicId,
              upTermAfter.uploadId!,
              `terminal_at=${after}`,
            ),
            ageSql("invoice_pdf_jobs", clinicId, jobBefore.jobId, `updated_at=${before}`),
            ageSql("invoice_pdf_jobs", clinicId, jobEqual.jobId, `updated_at=${equal}`),
            ageSql("invoice_pdf_jobs", clinicId, jobAfter.jobId, `updated_at=${after}`),
          ].join("\n"),
        );

        holder.send("COMMIT;\n\\q\n");
        await holder.done;

        const out = await simple.output;
        const returnedTs = out
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.includes("|"))
          ?.split("|")[0];
        expect(returnedTs).toBeDefined();
        // Exact microsecond equality between observed query_start and statement_timestamp().
        expect(owner(`SELECT (${q(returnedTs!)}::timestamptz = ${ts})::text`)).toBe("true");
      } finally {
        simple.kill();
        await simple.output.catch(() => undefined);
      }
    } finally {
      holder.close();
      await holder.done.catch(() => undefined);
    }

    const left = survivingIds(clinicId);
    expect(left.artifacts).not.toContain(artBefore.artifactId);
    expect(left.artifacts).toContain(artEqual.artifactId);
    expect(left.artifacts).toContain(artAfter.artifactId);

    // Note: artBefore's upload is also 10 days old so it disappears in the same call only if
    // it had no artifact before the upload DELETE; here artBefore was removed first in the same call.
    expect(left.uploads).not.toContain(upDelBefore.uploadId);
    expect(left.uploads).toContain(upDelEqual.uploadId);
    expect(left.uploads).toContain(upDelAfter.uploadId);

    expect(left.uploads).not.toContain(upTermBefore.uploadId);
    expect(left.uploads).toContain(upTermEqual.uploadId);
    expect(left.uploads).toContain(upTermAfter.uploadId);
    expect(left.uploads).toContain(upTermNull.uploadId);

    expect(left.jobs).not.toContain(jobBefore.jobId);
    expect(left.jobs).toContain(jobEqual.jobId);
    expect(left.jobs).toContain(jobAfter.jobId);

    // Through the dispatcher method: eight days goes and six stays on each clock.
    const c2 = seedPurgeClinic();
    const eight = "clock_timestamp() - interval '8 days'";
    const six = "clock_timestamp() - interval '6 days'";
    const recent = "clock_timestamp() - interval '1 day'";

    const a8 = seedTerminalChains(c2.clinicId, c2.invoiceId, [
      {
        jobUpdatedAt: recent,
        uploadState: "deleted",
        artifactState: "deleted",
        artifactDeletedAt: eight,
      },
    ])[0]!;
    const a6 = seedTerminalChains(c2.clinicId, c2.invoiceId, [
      {
        jobUpdatedAt: recent,
        uploadState: "deleted",
        artifactState: "deleted",
        artifactDeletedAt: six,
      },
    ])[0]!;
    const uDel8 = seedTerminalChains(c2.clinicId, c2.invoiceId, [
      {
        jobUpdatedAt: recent,
        uploadState: "deleted",
        uploadDeletedAt: eight,
        uploadTerminalAt: eight,
        withArtifact: false,
      },
    ])[0]!;
    const uDel6 = seedTerminalChains(c2.clinicId, c2.invoiceId, [
      {
        jobUpdatedAt: recent,
        uploadState: "deleted",
        uploadDeletedAt: six,
        uploadTerminalAt: eight,
        withArtifact: false,
      },
    ])[0]!;
    const uTerm6 = seedTerminalChains(c2.clinicId, c2.invoiceId, [
      {
        jobUpdatedAt: recent,
        uploadState: "deleted",
        uploadDeletedAt: eight,
        uploadTerminalAt: six,
        withArtifact: false,
      },
    ])[0]!;
    const j8 = seedTerminalChains(c2.clinicId, c2.invoiceId, [
      { jobUpdatedAt: eight, withUpload: false, withArtifact: false },
    ])[0]!;
    const j6 = seedTerminalChains(c2.clinicId, c2.invoiceId, [
      { jobUpdatedAt: six, withUpload: false, withArtifact: false },
    ])[0]!;

    await expect(outbox.purgeInvoicePdfEvidence(c2.clinicId)).resolves.toBeUndefined();

    const afterMethod = survivingIds(c2.clinicId);
    expect(afterMethod.artifacts).toEqual([a6.artifactId]);
    expect(afterMethod.uploads.sort()).toEqual(
      [a6.uploadId!, a8.uploadId!, uDel6.uploadId!, uTerm6.uploadId!].sort(),
    );
    expect(afterMethod.jobs).not.toContain(j8.jobId);
    expect(afterMethod.jobs).toContain(j6.jobId);
    expect(afterMethod.uploads).not.toContain(uDel8.uploadId);
  });
});
