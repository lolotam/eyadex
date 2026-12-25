import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDispatcherOutbox, DatabaseError, type DispatcherOutbox } from "@eyadex/db";

import {
  cancelSyntheticActiveJobs,
  dispatcherSql,
  dispatcherUrl,
  seedPurgeClinic,
  seedTerminalChains,
  survivingIds,
  urls,
} from "./pdf-purge-fixtures.ts";
import {
  cleanupProbeEvents,
  clearDeleteFaultTrigger,
  clearProbeTrigger,
  installDeleteFaultTrigger,
  installProbeTrigger,
  probePool,
  readPurgeCatalogFacts,
} from "./pdf-purge-session-helpers.ts";

let outbox: DispatcherOutbox;

const old = "clock_timestamp() - interval '10 days'";

beforeAll(() => {
  outbox = createDispatcherOutbox({ url: dispatcherUrl(), maxConnections: 1 });
});

beforeEach(cancelSyntheticActiveJobs);

afterAll(async () => {
  clearProbeTrigger();
  clearDeleteFaultTrigger();
  cleanupProbeEvents();
  cancelSyntheticActiveJobs();
  await outbox.close();
});

describe("invoice PDF purge session isolation and privileges (A10)", () => {
  it("scopes A then B then no clinic", async () => {
    const a = seedPurgeClinic();
    const b = seedPurgeClinic();
    const sharedJob = randomUUID();
    const sharedUpload = randomUUID();
    const sharedArtifact = randomUUID();

    seedTerminalChains(a.clinicId, a.invoiceId, [
      { jobId: sharedJob, uploadId: sharedUpload, artifactId: sharedArtifact, jobUpdatedAt: old },
    ]);
    seedTerminalChains(b.clinicId, b.invoiceId, [
      { jobId: sharedJob, uploadId: sharedUpload, artifactId: sharedArtifact, jobUpdatedAt: old },
    ]);

    await expect(outbox.purgeInvoicePdfEvidence(a.clinicId)).resolves.toBeUndefined();
    expect(survivingIds(a.clinicId)).toEqual({ jobs: [], uploads: [], artifacts: [] });
    expect(survivingIds(b.clinicId)).toEqual({
      jobs: [sharedJob],
      uploads: [sharedUpload],
      artifacts: [sharedArtifact],
    });

    // Replenish A before purging B; B must leave A untouched.
    const a2 = seedTerminalChains(a.clinicId, a.invoiceId, [{ jobUpdatedAt: old }])[0]!;
    await expect(outbox.purgeInvoicePdfEvidence(b.clinicId)).resolves.toBeUndefined();
    expect(survivingIds(b.clinicId)).toEqual({ jobs: [], uploads: [], artifacts: [] });
    const a2Expected = { jobs: [a2.jobId], uploads: [a2.uploadId!], artifacts: [a2.artifactId!] };
    expect(survivingIds(a.clinicId)).toEqual(a2Expected);

    // Replenish B too; direct fresh dispatcher LOGIN with absent then session-empty setting removes nothing.
    const b2 = seedTerminalChains(b.clinicId, b.invoiceId, [{ jobUpdatedAt: old }])[0]!;
    const b2Expected = { jobs: [b2.jobId], uploads: [b2.uploadId!], artifacts: [b2.artifactId!] };

    const absent = dispatcherSql(`
      SELECT (current_setting('app.clinic_id', true) IS NULL)::text;
      SELECT public.purge_invoice_pdf_evidence();
    `);
    expect(absent.split(/\r?\n/)[0]).toBe("true");
    expect(survivingIds(a.clinicId)).toEqual(a2Expected);
    expect(survivingIds(b.clinicId)).toEqual(b2Expected);

    // Set empty string at session scope and read it back immediately before the purge call.
    const empty = dispatcherSql(`
      SELECT 'set:' || set_config('app.clinic_id', '', false);
      SELECT 'read:' || COALESCE(current_setting('app.clinic_id', true), '<NULL>');
      SELECT public.purge_invoice_pdf_evidence();
    `);
    const emptyLines = empty.split(/\r?\n/);
    expect(emptyLines[0]).toBe("set:");
    expect(emptyLines[1]).toBe("read:");
    expect(survivingIds(a.clinicId)).toEqual(a2Expected);
    expect(survivingIds(b.clinicId)).toEqual(b2Expected);
  });

  it("returns a clean backend after commit and rollback", async () => {
    installProbeTrigger();
    const pool = createDispatcherOutbox({ url: dispatcherUrl(), maxConnections: 1 });
    try {
      const { clinicId, invoiceId } = seedPurgeClinic();
      seedTerminalChains(clinicId, invoiceId, [{ jobUpdatedAt: old }]);

      const before = await probePool(pool);
      expect(before.clean).toBe(true);

      await expect(pool.purgeInvoicePdfEvidence(clinicId)).resolves.toBeUndefined();
      const afterCommit = await probePool(pool);
      expect(afterCommit.pid).toBe(before.pid);
      expect(afterCommit.clean).toBe(true);

      // Force a rollback inside the purge and verify the same backend is still clean.
      const fault = seedTerminalChains(clinicId, invoiceId, [{ jobUpdatedAt: old }])[0]!;
      installDeleteFaultTrigger(clinicId, fault.jobId);
      try {
        await expect(pool.purgeInvoicePdfEvidence(clinicId)).rejects.toBeInstanceOf(DatabaseError);
        const afterRollback = await probePool(pool);
        expect(afterRollback.pid).toBe(before.pid);
        expect(afterRollback.clean).toBe(true);
      } finally {
        clearDeleteFaultTrigger();
      }
    } finally {
      clearProbeTrigger();
      await pool.close();
    }
  });

  it("rolls back earlier deletes on the last delete", async () => {
    installProbeTrigger();
    const pool = createDispatcherOutbox({ url: dispatcherUrl(), maxConnections: 1 });
    try {
      const { clinicId, invoiceId } = seedPurgeClinic();
      const chain = seedTerminalChains(clinicId, invoiceId, [{ jobUpdatedAt: old }])[0]!;
      const before = await probePool(pool);
      expect(before.clean).toBe(true);

      installDeleteFaultTrigger(clinicId, chain.jobId);
      try {
        const failure = await pool.purgeInvoicePdfEvidence(clinicId).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(DatabaseError);
        expect((failure as DatabaseError).code).toBe("P0001");
        expect(survivingIds(clinicId)).toEqual({
          jobs: [chain.jobId],
          uploads: [chain.uploadId!],
          artifacts: [chain.artifactId!],
        });
        const after = await probePool(pool);
        expect(after.pid).toBe(before.pid);
        expect(after.clean).toBe(true);
      } finally {
        clearDeleteFaultTrigger();
      }

      await expect(pool.purgeInvoicePdfEvidence(clinicId)).resolves.toBeUndefined();
      expect(survivingIds(clinicId)).toEqual({ jobs: [], uploads: [], artifacts: [] });
    } finally {
      clearProbeTrigger();
      await pool.close();
    }
  });

  it("keeps the dispatcher off all three tables", async () => {
    const { clinicId, invoiceId } = seedPurgeClinic();
    const chain = seedTerminalChains(clinicId, invoiceId, [{ jobUpdatedAt: old }])[0]!;

    // Wrong login role fails the dispatcher open check before purge.
    const appAsDispatcher = createDispatcherOutbox({ url: urls().app, maxConnections: 1 });
    try {
      await expect(appAsDispatcher.purgeInvoicePdfEvidence(clinicId)).rejects.toThrow(
        /eyadex_dispatcher/,
      );
      expect(survivingIds(clinicId)).toEqual({
        jobs: [chain.jobId],
        uploads: [chain.uploadId!],
        artifacts: [chain.artifactId!],
      });
    } finally {
      await appAsDispatcher.close();
    }

    await expect(outbox.purgeInvoicePdfEvidence(clinicId)).resolves.toBeUndefined();
    expect(survivingIds(clinicId)).toEqual({ jobs: [], uploads: [], artifacts: [] });

    const facts = readPurgeCatalogFacts();
    expect(facts.deletePrivs).toHaveLength(12);
    for (const row of facts.deletePrivs) {
      expect(row.allowed, `${row.role} DELETE on ${row.table}`).toBe(false);
    }
    expect(facts.nonAppAccess).toHaveLength(9);
    for (const row of facts.nonAppAccess) {
      expect(row.allowed, `${row.role} access on ${row.table}`).toBe(false);
    }
    expect(facts.fn).toMatchObject({
      prosecdef: true,
      owner: "eyadex_pdf_retention",
      proconfig: ["search_path=pg_catalog"],
    });
    expect(facts.fnPrivs).toEqual([
      { role: "eyadex_app", allowed: false },
      { role: "eyadex_auth", allowed: false },
      { role: "eyadex_dispatcher", allowed: true },
      { role: "eyadex_platform", allowed: false },
      { role: "public", allowed: false },
    ]);
    expect(facts.retentionRoleOk).toBe(true);
    expect(facts.retentionTablePrivs).toEqual([
      { table: "invoice_pdf_artifacts", ok: true },
      { table: "invoice_pdf_jobs", ok: true },
      { table: "invoice_pdf_upload_attempts", ok: true },
    ]);
    expect(facts.forcedRlsCount).toBe(3);
    expect(facts.retentionPolicyCount).toBe(3);
  });
});
