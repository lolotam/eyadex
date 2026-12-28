import type { Invoice } from "@eyadex/contracts/finance";
import type { CurrencyCode } from "@eyadex/contracts/money";
import { sql, type Database } from "@eyadex/db";

import { pdfRenderRevisions } from "../domain/pdf-render-revision.ts";
import type {
  PdfRenderInputs,
  PdfRenderInputsAnswer,
  PdfRenderSnapshot,
} from "../ports/pdf-render-inputs.ts";
import { withPdfDbFailure } from "./pg-pdf-db-failure.ts";

interface LineRow {
  position: number;
  kind: Invoice["lines"][number]["kind"];
  service_id: string | null;
  provider_id: string | null;
  description_ar: string;
  description_en: string;
  quantity: number;
  unit_price_minor: string;
  line_discount: Invoice["lines"][number]["discount"];
  line_total_minor: string;
}

interface SnapshotRow {
  id: string;
  number: string;
  status: Invoice["status"];
  source: Invoice["source"];
  source_id: string | null;
  branch_id: string;
  branch_name_ar: string;
  branch_name_en: string;
  patient_id: string;
  issued_at: string;
  currency: CurrencyCode;
  currency_exponent: number;
  subtotal_minor: string;
  discount_minor: string;
  tax_rate_bp: number;
  tax_minor: string;
  total_minor: string;
  invoice_discount: Invoice["invoiceDiscount"];
  void_reason: string | null;
  voided_at: string | null;
  version: number;
  clinic_ar: string;
  clinic_en: string;
  timezone: string;
  commercial_reg_no: string | null;
  logo_blob_key: string | null;
  address: string | null;
  phone: string | null;
  full_name: string;
  lines: LineRow[];
}

/**
 * قارئ مدخلات الرسم على PostgreSQL؛ غير مسجل في تركيب العامل الحالي.
 *
 * `read` بيخرج عبر `withPdfDbFailure`: خطأ القاعدة بيوصل مصنّفًا `pdf_db_unavailable`، وهوية
 * الرسم غير القانونية بتفضل `TypeError` كما هي.
 */
export class PgPdfRenderInputs implements PdfRenderInputs {
  constructor(private readonly db: Database) {}

  // async on purpose: a malformed render revision must surface as a rejected promise, never as a
  // synchronous throw out of the port (packages/db/src/tenant.ts keeps the same convention).
  read(
    clinicId: string,
    invoiceId: string,
    invoiceVersion: number,
    renderRevision: string,
  ): Promise<PdfRenderInputsAnswer> {
    return withPdfDbFailure(async () => {
      // Parsed before any transaction opens, so a malformed identity never reaches the database.
      const revisions = pdfRenderRevisions(renderRevision);
      return this.db.withTenant(clinicId, async (tx) => {
        // One statement, so the totals and the lines can never come from two committed versions; no
        // row lock, so a writer holding the invoice row never delays a render.
        const [row] =
          await tx.execute<SnapshotRow>(sql`SELECT i.id, i.number, i.status, i.source, i.source_id,
            i.branch_id, b.name_ar AS branch_name_ar, b.name_en AS branch_name_en, i.patient_id,
            to_char(i.issued_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS issued_at,
            i.currency, i.currency_exponent, i.subtotal_minor::text, i.discount_minor::text, i.tax_rate_bp,
            i.tax_minor::text, i.total_minor::text, i.invoice_discount, i.void_reason,
            to_char(i.voided_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS voided_at, i.version,
            c.name_ar AS clinic_ar, c.name_en AS clinic_en, c.timezone, c.commercial_reg_no,
            c.logo_blob_key, b.address, b.phone, p.full_name,
            COALESCE((SELECT jsonb_agg(l ORDER BY l.position) FROM (
              SELECT position, kind, service_id, provider_id, description_ar, description_en, quantity,
                unit_price_minor::text AS unit_price_minor, line_discount, line_total_minor::text AS line_total_minor
              FROM invoice_lines
              WHERE clinic_id = i.clinic_id AND invoice_id = i.id AND archived_at IS NULL
            ) l), '[]'::jsonb) AS lines
          FROM invoices i
          JOIN branches b ON b.clinic_id = i.clinic_id AND b.id = i.branch_id
          JOIN clinics c ON c.id = i.clinic_id
          JOIN patients p ON p.clinic_id = i.clinic_id AND p.id = i.patient_id
          WHERE i.clinic_id = ${clinicId} AND i.id = ${invoiceId} AND i.version = ${invoiceVersion}
            AND c.pdf_display_revision::text = ${revisions.clinic}
            AND b.pdf_display_revision::text = ${revisions.branch}
            AND p.pdf_display_revision::text = ${revisions.patient}`);
        return row === undefined ? { kind: "stale" } : { kind: "ready", snapshot: toSnapshot(row) };
      });
    });
  }
}

/** The contract's own shape: the stored money strings, no arithmetic, no settlement, no patient fields. */
function toSnapshot(row: SnapshotRow): PdfRenderSnapshot {
  return {
    invoice: {
      id: row.id,
      number: row.number,
      status: row.status,
      source: row.source,
      sourceId: row.source_id,
      branchId: row.branch_id,
      branchNameAr: row.branch_name_ar,
      branchNameEn: row.branch_name_en,
      patientId: row.patient_id,
      issuedAt: row.issued_at,
      currency: row.currency,
      currencyExponent: row.currency_exponent,
      subtotalMinor: row.subtotal_minor,
      discountMinor: row.discount_minor,
      taxRateBp: row.tax_rate_bp,
      taxMinor: row.tax_minor,
      totalMinor: row.total_minor,
      invoiceDiscount: row.invoice_discount,
      lines: row.lines.map((line) => ({
        position: line.position,
        kind: line.kind,
        serviceId: line.service_id,
        providerId: line.provider_id,
        descriptionAr: line.description_ar,
        descriptionEn: line.description_en,
        quantity: line.quantity,
        unitPriceMinor: line.unit_price_minor,
        discount: line.line_discount,
        lineTotalMinor: line.line_total_minor,
      })),
      voidReason: row.void_reason,
      voidedAt: row.voided_at,
      version: row.version,
    },
    header: {
      clinicAr: row.clinic_ar,
      clinicEn: row.clinic_en,
      timezone: row.timezone,
      address: row.address,
      phone: row.phone,
      commercialRegNo: row.commercial_reg_no,
    },
    patientName: row.full_name,
    logoKey: row.logo_blob_key,
  };
}
