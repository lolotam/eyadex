import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { owner, ownerJson, q, urls, type LockHold } from "./pdf-job-fixtures.ts";

/** هوية الرسم التي تحملها كل مهمة في هذه العيّنات؛ المراجعات الثلاث كلها 1. */
export const RENDER_REVISION = "typst:1:1:1";

/** حقول العرض المزروعة؛ كلها بدائل تركيبية، فلا رقم هاتف ولا هوية مدنية حقيقية في أي مكان. */
export const FACTS = {
  clinicAr: "عيادة تجريبية",
  clinicEn: "synthetic clinic en",
  timezone: "Asia/Kuwait",
  commercialRegNo: "SYN-REG-1",
  logoKey: "synthetic-logo-key",
  branchAr: "فرع تجريبي",
  branchEn: "synthetic branch en",
  address: "SYNTHETIC ADDRESS",
  phone: "SYNTHETIC-BRANCH-PHONE",
  patientName: "SYNTHETIC PATIENT",
  // `patients_file_number_numeric` (0019): a plain positive integer, so it cannot be a distinctive string.
  fileNumber: "1",
  patientPhone: "SYNTHETIC-PATIENT-PHONE",
  civilIdEnc: "synthetic-civil-envelope",
  civilIdHmac: "0".repeat(64),
  civilIdLast4: "0000",
  invoiceNumber: "SYN-R1",
  issuedAt: "2026-01-02T03:04:05.678Z",
  voidNumber: "SYN-R2",
  voidReason: "synthetic void reason",
  voidedAt: "2026-02-03T04:05:06.789Z",
  subtotalMinor: "13000",
  discountMinor: "1000",
  taxRateBp: 500,
  taxMinor: "600",
  totalMinor: "12600",
  invoiceDiscount: { kind: "amount", minor: "700", reason: "synthetic invoice discount reason" },
  lineDiscount: { kind: "pct", bp: 1000, reason: "synthetic line discount reason" },
} as const;

/** السطران الحيان بترتيب العرض؛ البذرة تكتب السطر الأعلى أولاً عشان الترتيب يثبت. */
export const ACTIVE_LINES = [
  {
    position: 0,
    descriptionAr: "سطر تجريبي صفر",
    descriptionEn: "synthetic line zero",
    quantity: 2,
    unitPriceMinor: "5000",
    discount: null,
    lineTotalMinor: "10000",
  },
  {
    position: 1,
    descriptionAr: "سطر تجريبي واحد",
    descriptionEn: "synthetic line one",
    quantity: 1,
    unitPriceMinor: "3000",
    discount: FACTS.lineDiscount,
    lineTotalMinor: "2700",
  },
] as const;

/** سطر مؤرشف في نفس الفاتورة؛ ما يصحش يظهر في اللقطة. */
export const ARCHIVED_LINE_DESCRIPTION_EN = "synthetic archived line";

export interface RenderWorld {
  readonly clinicId: string;
  readonly branchId: string;
  readonly patientId: string;
  readonly serviceId: string;
  readonly invoiceId: string;
  readonly voidInvoiceId: string;
  readonly otherClinicId: string;
  readonly otherInvoiceId: string;
}

interface ClinicShape {
  readonly clinicId: string;
  readonly branchId: string;
  readonly patientId: string;
  readonly serviceId: string;
  readonly invoiceId: string;
  readonly voidInvoiceId: string;
}

const lineInsert = (
  clinicId: string,
  invoiceId: string,
  serviceId: string,
  id: string,
  line: {
    position: number;
    descriptionAr: string;
    descriptionEn: string;
    quantity: number;
    unitPriceMinor: string;
    discount: object | null;
    lineTotalMinor: string;
  },
  archived: boolean,
): string => `INSERT INTO invoice_lines (clinic_id,id,invoice_id,position,kind,service_id,provider_id,
    description_ar,description_en,quantity,unit_price_minor,line_discount,line_total_minor,archived_at,
    created_at,updated_at)
  VALUES (${q(clinicId)},${q(id)},${q(invoiceId)},${line.position},'service',${q(serviceId)},NULL,
    ${q(line.descriptionAr)},${q(line.descriptionEn)},${line.quantity},${line.unitPriceMinor},
    ${line.discount === null ? "NULL" : `${q(JSON.stringify(line.discount))}::jsonb`},
    ${line.lineTotalMinor},${archived ? "clock_timestamp()" : "NULL"},clock_timestamp(),
    clock_timestamp());`;

function seedClinicShape(): ClinicShape {
  const clinicId = randomUUID();
  const branchId = randomUUID();
  const patientId = randomUUID();
  const serviceId = randomUUID();
  const invoiceId = randomUUID();
  const voidInvoiceId = randomUUID();
  const voidLineId = randomUUID();
  owner(`INSERT INTO clinics (id,slug,name_ar,name_en,specialty,default_language,timezone,status,
      expires_at,max_users,max_branches,commercial_reg_no,logo_blob_key,created_at,updated_at)
    VALUES (${q(clinicId)},${q(`p4b2-${clinicId.slice(0, 8)}`)},${q(FACTS.clinicAr)},${q(FACTS.clinicEn)},
      'general','en',${q(FACTS.timezone)},'active',clock_timestamp()+interval '1 day',10,10,
      ${q(FACTS.commercialRegNo)},${q(FACTS.logoKey)},clock_timestamp(),clock_timestamp());
    INSERT INTO branches (clinic_id,id,name_ar,name_en,address,phone,is_active,created_at,updated_at)
    VALUES (${q(clinicId)},${q(branchId)},${q(FACTS.branchAr)},${q(FACTS.branchEn)},${q(FACTS.address)},
      ${q(FACTS.phone)},true,clock_timestamp(),clock_timestamp());
    INSERT INTO patients (clinic_id,id,file_number,full_name,phone,birth_date,gender,
      registration_branch_id,civil_id_enc,civil_id_hmac,civil_id_last4,status,created_at,updated_at)
    VALUES (${q(clinicId)},${q(patientId)},${q(FACTS.fileNumber)},${q(FACTS.patientName)},
      ${q(FACTS.patientPhone)},'2000-01-01','male',${q(branchId)},${q(FACTS.civilIdEnc)},
      ${q(FACTS.civilIdHmac)},${q(FACTS.civilIdLast4)},'active',clock_timestamp(),clock_timestamp());
    INSERT INTO clinic_services (clinic_id,id,name_ar,name_en,duration_minutes,status,created_at,updated_at)
    VALUES (${q(clinicId)},${q(serviceId)},'synthetic service ar','synthetic service en',20,'active',
      clock_timestamp(),clock_timestamp());
    INSERT INTO invoices (clinic_id,id,branch_id,patient_id,year,number_seq,number,status,source,
      issued_at,currency,currency_exponent,subtotal_minor,discount_minor,tax_rate_bp,tax_minor,
      total_minor,invoice_discount,created_by,created_at,updated_at)
    VALUES (${q(clinicId)},${q(invoiceId)},${q(branchId)},${q(patientId)},2026,1,
      ${q(FACTS.invoiceNumber)},'issued','manual',${q(FACTS.issuedAt)}::timestamptz,'KWD',3,
      ${FACTS.subtotalMinor},${FACTS.discountMinor},${FACTS.taxRateBp},${FACTS.taxMinor},
      ${FACTS.totalMinor},${q(JSON.stringify(FACTS.invoiceDiscount))}::jsonb,${q(branchId)},
      clock_timestamp(),clock_timestamp());
    INSERT INTO invoices (clinic_id,id,branch_id,patient_id,year,number_seq,number,status,source,
      issued_at,currency,currency_exponent,subtotal_minor,discount_minor,tax_rate_bp,tax_minor,
      total_minor,void_reason,voided_at,created_by,created_at,updated_at)
    VALUES (${q(clinicId)},${q(voidInvoiceId)},${q(branchId)},${q(patientId)},2026,2,
      ${q(FACTS.voidNumber)},'void','manual',${q(FACTS.issuedAt)}::timestamptz,'KWD',3,
      ${FACTS.subtotalMinor},0,0,0,${FACTS.subtotalMinor},${q(FACTS.voidReason)},
      ${q(FACTS.voidedAt)}::timestamptz,${q(branchId)},clock_timestamp(),clock_timestamp());
    ${lineInsert(clinicId, invoiceId, serviceId, randomUUID(), ACTIVE_LINES[1], false)}
    ${lineInsert(clinicId, invoiceId, serviceId, randomUUID(), ACTIVE_LINES[0], false)}
    ${lineInsert(
      clinicId,
      invoiceId,
      serviceId,
      randomUUID(),
      {
        position: 2,
        descriptionAr: "synthetic archived line ar",
        descriptionEn: ARCHIVED_LINE_DESCRIPTION_EN,
        quantity: 1,
        unitPriceMinor: "1000",
        discount: null,
        lineTotalMinor: "1000",
      },
      true,
    )}
    ${lineInsert(clinicId, voidInvoiceId, serviceId, voidLineId, ACTIVE_LINES[0], false)}`);
  return { clinicId, branchId, patientId, serviceId, invoiceId, voidInvoiceId };
}

export function seedRenderWorld(): RenderWorld {
  const first = seedClinicShape();
  const second = seedClinicShape();
  return { ...first, otherClinicId: second.clinicId, otherInvoiceId: second.invoiceId };
}

export interface SeededLine {
  readonly position: number;
  readonly descriptionEn: string;
  readonly archived: boolean;
}

export function seededLines(clinicId: string, invoiceId: string): SeededLine[] {
  return ownerJson<SeededLine[]>(`SELECT position,description_en AS "descriptionEn",
    (archived_at IS NOT NULL) AS archived FROM invoice_lines
    WHERE clinic_id=${q(clinicId)} AND invoice_id=${q(invoiceId)} ORDER BY position`);
}

export interface InvoiceFacts {
  readonly version: number;
  readonly status: string;
}

export function invoiceFacts(clinicId: string, invoiceId: string): InvoiceFacts | undefined {
  return ownerJson<InvoiceFacts[]>(`SELECT version,status FROM invoices
    WHERE clinic_id=${q(clinicId)} AND id=${q(invoiceId)}`)[0];
}

export function moveInvoiceVersion(clinicId: string, invoiceId: string, version: number): void {
  owner(`UPDATE invoices SET version=${version},updated_at=clock_timestamp()
    WHERE clinic_id=${q(clinicId)} AND id=${q(invoiceId)}`);
}

/** Each of the three moves writes a guarded display column, so the trigger bumps only that revision. */
export function moveClinicRevision(clinicId: string): void {
  owner(
    `UPDATE clinics SET name_ar='moved clinic ar',updated_at=clock_timestamp() WHERE id=${q(clinicId)}`,
  );
}

export function moveBranchRevision(clinicId: string, branchId: string): void {
  owner(`UPDATE branches SET address='MOVED ADDRESS',updated_at=clock_timestamp()
    WHERE clinic_id=${q(clinicId)} AND id=${q(branchId)}`);
}

export function movePatientRevision(clinicId: string, patientId: string): void {
  owner(`UPDATE patients SET full_name='MOVED PATIENT',updated_at=clock_timestamp()
    WHERE clinic_id=${q(clinicId)} AND id=${q(patientId)}`);
}

/** The revision triple as stored right now, so a moved guard can be read again with a fresh identity. */
export function renderRevisionNow(world: RenderWorld): string {
  const [row] = ownerJson<{ clinic: string; branch: string; patient: string }[]>(
    `SELECT c.pdf_display_revision::text AS clinic,b.pdf_display_revision::text AS branch,
       p.pdf_display_revision::text AS patient
     FROM clinics c,branches b,patients p
     WHERE c.id=${q(world.clinicId)} AND b.clinic_id=c.id AND b.id=${q(world.branchId)}
       AND p.clinic_id=c.id AND p.id=${q(world.patientId)}`,
  );
  return `typst:${row!.clinic}:${row!.branch}:${row!.patient}`;
}

export interface InvoiceLockHold extends LockHold {
  /** True while the holder is still inside its uncommitted transaction. */
  stillHeld(): boolean;
}

/**
 * A second connection holds an uncommitted `FOR UPDATE` on the invoice row. It owns its own module:
 * `pdf-job-fixtures.ts` must not grow, and the invoice row is not the job row it locks.
 */
export function holdInvoiceLock(
  clinicId: string,
  invoiceId: string,
  seconds = 30,
): InvoiceLockHold {
  const marker = `p4b2-${randomUUID().replace(/-/g, "")}`;
  const dir = mkdtempSync(join(tmpdir(), "eyadex-p4b2-lock-"));
  const file = join(dir, "hold.sql");
  writeFileSync(
    file,
    // Every table the reader touches, so a scoped `FOR SHARE OF c, b, p` or a line lock would block too.
    `BEGIN;\nSELECT id FROM invoices WHERE clinic_id=${q(clinicId)} AND id=${q(invoiceId)} FOR UPDATE;\n` +
      `SELECT id FROM clinics WHERE id=${q(clinicId)} FOR UPDATE;\n` +
      `SELECT id FROM branches WHERE clinic_id=${q(clinicId)} FOR UPDATE;\n` +
      `SELECT id FROM patients WHERE clinic_id=${q(clinicId)} FOR UPDATE;\n` +
      `SELECT id FROM invoice_lines WHERE clinic_id=${q(clinicId)} AND invoice_id=${q(invoiceId)} FOR UPDATE;\n` +
      `SELECT pg_sleep(${seconds});\nCOMMIT;\n`,
    "ascii",
  );
  let exited: number | null = null;
  const child: ChildProcess = spawn("psql", [urls().owner, "-v", "ON_ERROR_STOP=1", "-f", file], {
    stdio: "ignore",
    env: { ...process.env, PGAPPNAME: marker },
  });
  const held = (): boolean =>
    owner(`SELECT count(*) FROM pg_stat_activity
      WHERE pid<>pg_backend_pid() AND application_name='${marker}'
        AND state='active' AND wait_event='PgSleep'`) === "1";
  const done = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => {
      exited = code ?? 1;
      rmSync(dir, { recursive: true, force: true });
      if (code === 0) resolve();
      else reject(new Error(`psql lock holder exited ${code}`));
    });
  });
  const ready = (async () => {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      if (exited !== null) throw new Error(`lock holder exited early (${exited})`);
      if (held()) return;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    child.kill();
    throw new Error("lock holder did not reach PgSleep");
  })();
  return { ready, done, stop: () => child.kill(), stillHeld: held };
}
