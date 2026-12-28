import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import { bootWorker } from "../main.ts";
import { ownerOnDb, testDbUrls } from "../invoice-pdfs/__tests__/pdf-runtime-fixtures.ts";
import { validWorkerEnv } from "./worker-lifecycle-fixtures.ts";

function snapshotEvidence(ownerUrl: string, clinicId: string) {
  return {
    jobs: ownerOnDb(
      ownerUrl,
      `SELECT count(*) || ':' || COALESCE(string_agg(id::text || '/' || status || '/' || fence::text, ',' ORDER BY id), '')` +
        ` FROM public.invoice_pdf_jobs WHERE clinic_id = '${clinicId}';`,
    ),
    uploads: ownerOnDb(
      ownerUrl,
      `SELECT count(*) || ':' || COALESCE(string_agg(id::text || '/' || state, ',' ORDER BY id), '')` +
        ` FROM public.invoice_pdf_upload_attempts WHERE clinic_id = '${clinicId}';`,
    ),
    artifacts: ownerOnDb(
      ownerUrl,
      `SELECT count(*) || ':' || COALESCE(string_agg(id::text || '/' || state, ',' ORDER BY id), '')` +
        ` FROM public.invoice_pdf_artifacts WHERE clinic_id = '${clinicId}';`,
    ),
    capacity: ownerOnDb(ownerUrl, `SELECT admitted FROM public.invoice_pdf_capacity;`),
  };
}

describe("worker disabled restart with due PDF evidence (A11)", () => {
  it("leaves jobs, uploads, artifacts, and capacity completely untouched across two disabled restarts", async () => {
    const urls = testDbUrls();
    const clinicId = randomUUID();
    const branchId = randomUUID();
    const patientId = randomUUID();
    const invoiceId = randomUUID();
    const jobId = randomUUID();
    const featureId = randomUUID();
    const nowSql = "clock_timestamp()";

    ownerOnDb(
      urls.owner,
      `INSERT INTO public.clinics (id,slug,name_ar,name_en,specialty,default_language,timezone,
         status,expires_at,max_users,max_branches,created_at,updated_at)
       VALUES ('${clinicId}','syn-${clinicId.slice(0, 8)}','synthetic','synthetic','general','en','UTC','active',
         ${nowSql} + interval '30 days',10,10,${nowSql},${nowSql});
       INSERT INTO public.branches (clinic_id,id,name_ar,name_en,is_active,created_at,updated_at)
       VALUES ('${clinicId}','${branchId}','synthetic','synthetic',true,${nowSql},${nowSql});
       INSERT INTO public.patients (clinic_id,id,file_number,full_name,phone,birth_date,gender,
         registration_branch_id,status,created_at,updated_at)
       VALUES ('${clinicId}','${patientId}','1','synthetic','+96500000000','2000-01-01','male',
         '${branchId}','active',${nowSql},${nowSql});
       INSERT INTO public.invoices (clinic_id,id,branch_id,patient_id,year,number_seq,number,status,source,
         issued_at,currency,currency_exponent,subtotal_minor,discount_minor,tax_rate_bp,tax_minor,total_minor,
         created_by,created_at,updated_at)
       VALUES ('${clinicId}','${invoiceId}','${branchId}','${patientId}',2026,1,'INV-RST-1','issued','manual',
         ${nowSql},'KWD',3,1000,0,0,0,1000,'${clinicId}',${nowSql},${nowSql});
       INSERT INTO public.clinic_features (clinic_id,id,module,enabled,updated_at)
       VALUES ('${clinicId}','${featureId}','finance',true,${nowSql});
       INSERT INTO public.invoice_pdf_jobs (clinic_id,id,invoice_id,invoice_version,render_revision,status,
         attempt,retry_count,fence,clinic_slot,created_at,updated_at)
       VALUES ('${clinicId}','${jobId}','${invoiceId}',1,'typst-v1:1:1:1','queued',0,0,0,1,${nowSql},${nowSql});`,
    );

    try {
      const before = snapshotEvidence(urls.owner, clinicId);
      const env = validWorkerEnv({
        DATABASE_URL: urls.app,
        PLATFORM_DATABASE_URL: urls.platform,
        DISPATCHER_DATABASE_URL: urls.dispatcher,
        INVOICE_PDFS_ENABLED: "false",
        WORKER_HOST: "127.0.0.1",
        WORKER_PORT: "3002",
      });

      for (let round = 0; round < 2; round += 1) {
        const app = await bootWorker(env, { useProcessExit: false, port: 0 });
        try {
          const address = app.getHttpServer().address() as { port: number };
          const ready = await fetch(`http://127.0.0.1:${address.port}/health/ready`);
          expect(ready.status).toBe(200);
          const body = (await ready.json()) as { pools: Record<string, string> };
          expect(Object.keys(body.pools).sort()).toEqual(["app", "dispatcher", "platform"]);
        } finally {
          await app.close();
        }
      }

      const after = snapshotEvidence(urls.owner, clinicId);
      expect(after).toEqual(before);
    } finally {
      ownerOnDb(
        urls.owner,
        `UPDATE public.invoice_pdf_jobs
         SET status='cancelled', clinic_slot=NULL, cleanup_due_at=clock_timestamp(), error_code='cancelled'
         WHERE clinic_id='${clinicId}';
         DELETE FROM public.invoice_pdf_jobs WHERE clinic_id = '${clinicId}';
         DELETE FROM public.clinic_features WHERE clinic_id = '${clinicId}';
         DELETE FROM public.invoices WHERE clinic_id = '${clinicId}';
         DELETE FROM public.patients WHERE clinic_id = '${clinicId}';
         DELETE FROM public.branches WHERE clinic_id = '${clinicId}';
         DELETE FROM public.clinics WHERE id = '${clinicId}';`,
      );
    }
  });
});
