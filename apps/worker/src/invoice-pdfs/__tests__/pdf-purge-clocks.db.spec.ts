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
    const [
      artBefore,
      artEqual,
      artAfter,
      upDelBefore,
      upDelEqual,
      upDelAfter,
      upTermBefore,
      upTermEqual,
      upTermAfter,
      upTermNull,
      jobBefore,
      jobEqual,
      jobAfter,
    ] = seedTerminalChains(clinicId, invoiceId, [
      { jobUpdatedAt: old, uploadState: "deleted", artifactState: "deleted" },
      { jobUpdatedAt: old, uploadState: "deleted", artifactState: "deleted" },
      { jobUpdatedAt: old, uploadState: "deleted", artifactState: "deleted" },
      { jobUpdatedAt: old, uploadState: "deleted", withArtifact: false },
      { jobUpdatedAt: old, uploadState: "deleted", withArtifact: false },
      { jobUpdatedAt: old, uploadState: "deleted", withArtifact: false },
      { jobUpdatedAt: old, uploadState: "deleted", withArtifact: false },
      { jobUpdatedAt: old, uploadState: "deleted", withArtifact: false },
      { jobUpdatedAt: old, uploadState: "deleted", withArtifact: false },
      { jobUpdatedAt: old, uploadState: "deleted", withArtifact: false, uploadTerminalAt: null },
      { jobUpdatedAt: old, withUpload: false, withArtifact: false },
      { jobUpdatedAt: old, withUpload: false, withArtifact: false },
      { jobUpdatedAt: old, withUpload: false, withArtifact: false },
    ]);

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
              artBefore!.artifactId!,
              `deleted_at=${before}`,
            ),
            ageSql("invoice_pdf_artifacts", clinicId, artEqual!.artifactId!, `deleted_at=${equal}`),
            ageSql("invoice_pdf_artifacts", clinicId, artAfter!.artifactId!, `deleted_at=${after}`),
            ageSql(
              "invoice_pdf_upload_attempts",
              clinicId,
              upDelBefore!.uploadId!,
              `deleted_at=${before}`,
            ),
            ageSql(
              "invoice_pdf_upload_attempts",
              clinicId,
              upDelEqual!.uploadId!,
              `deleted_at=${equal}`,
            ),
            ageSql(
              "invoice_pdf_upload_attempts",
              clinicId,
              upDelAfter!.uploadId!,
              `deleted_at=${after}`,
            ),
            ageSql(
              "invoice_pdf_upload_attempts",
              clinicId,
              upTermBefore!.uploadId!,
              `terminal_at=${before}`,
            ),
            ageSql(
              "invoice_pdf_upload_attempts",
              clinicId,
              upTermEqual!.uploadId!,
              `terminal_at=${equal}`,
            ),
            ageSql(
              "invoice_pdf_upload_attempts",
              clinicId,
              upTermAfter!.uploadId!,
              `terminal_at=${after}`,
            ),
            ageSql("invoice_pdf_jobs", clinicId, jobBefore!.jobId, `updated_at=${before}`),
            ageSql("invoice_pdf_jobs", clinicId, jobEqual!.jobId, `updated_at=${equal}`),
            ageSql("invoice_pdf_jobs", clinicId, jobAfter!.jobId, `updated_at=${after}`),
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
    // artBefore's upload and job are also 10 days old so removing its artifact cascades through
    // the remaining two statements of that same call; upDelBefore and upTermBefore lose their
    // jobs in the same call for the same reason.
    expect(left.artifacts).toEqual([artEqual!.artifactId!, artAfter!.artifactId!].sort());
    expect(left.uploads).toEqual(
      [
        artEqual!.uploadId!,
        artAfter!.uploadId!,
        upDelEqual!.uploadId!,
        upDelAfter!.uploadId!,
        upTermEqual!.uploadId!,
        upTermAfter!.uploadId!,
        upTermNull!.uploadId!,
      ].sort(),
    );
    expect(left.jobs).toEqual(
      [
        artEqual!.jobId,
        artAfter!.jobId,
        upDelEqual!.jobId,
        upDelAfter!.jobId,
        upTermEqual!.jobId,
        upTermAfter!.jobId,
        upTermNull!.jobId,
        jobEqual!.jobId,
        jobAfter!.jobId,
      ].sort(),
    );

    // Through the dispatcher method: eight days goes and six stays on each clock.
    const c2 = seedPurgeClinic();
    const eight = "clock_timestamp() - interval '8 days'";
    const six = "clock_timestamp() - interval '6 days'";
    const recent = "clock_timestamp() - interval '1 day'";

    const [a8, a6, uDel8, uDel6, uTerm6, j8, j6] = seedTerminalChains(c2.clinicId, c2.invoiceId, [
      {
        jobUpdatedAt: recent,
        uploadState: "deleted",
        artifactState: "deleted",
        artifactDeletedAt: eight,
      },
      {
        jobUpdatedAt: recent,
        uploadState: "deleted",
        artifactState: "deleted",
        artifactDeletedAt: six,
      },
      {
        jobUpdatedAt: recent,
        uploadState: "deleted",
        uploadDeletedAt: eight,
        uploadTerminalAt: eight,
        withArtifact: false,
      },
      {
        jobUpdatedAt: recent,
        uploadState: "deleted",
        uploadDeletedAt: six,
        uploadTerminalAt: eight,
        withArtifact: false,
      },
      {
        jobUpdatedAt: recent,
        uploadState: "deleted",
        uploadDeletedAt: eight,
        uploadTerminalAt: six,
        withArtifact: false,
      },
      { jobUpdatedAt: eight, withUpload: false, withArtifact: false },
      { jobUpdatedAt: six, withUpload: false, withArtifact: false },
    ]);

    await expect(outbox.purgeInvoicePdfEvidence(c2.clinicId)).resolves.toBeUndefined();

    const afterMethod = survivingIds(c2.clinicId);
    expect(afterMethod.artifacts).toEqual([a6!.artifactId!]);
    expect(afterMethod.uploads).toEqual(
      [a6!.uploadId!, a8!.uploadId!, uDel6!.uploadId!, uTerm6!.uploadId!].sort(),
    );
    expect(afterMethod.jobs).toEqual(
      [a8!.jobId, a6!.jobId, uDel8!.jobId, uDel6!.jobId, uTerm6!.jobId, j6!.jobId].sort(),
    );
    expect(afterMethod.jobs).not.toContain(j8!.jobId);
  });
});
