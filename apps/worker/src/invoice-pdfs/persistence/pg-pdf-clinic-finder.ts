import { sql, type Database } from "@eyadex/db";

import { PDF_CLINIC_PAGE_MAX, type PdfClinicFinder } from "../ports/pdf-clinic-finder.ts";
import { withPdfDbFailure } from "./pg-pdf-db-failure.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface ClinicIdRow {
  readonly id: string;
}

/**
 * دليل عيادات PDF على PostgreSQL (ADR-0043 §5)؛ غير مسجل في تركيب العامل الحالي.
 *
 * بيقرا `clinics.id` بس، من دور `eyadex_platform` وجوه `withNoTenant`، بترتيب تصاعدي ثابت
 * ومؤشّر صفحة. الصفحة الأولى والباقي جملتين منفصلتين، والمعرّفات بترجع بعد ما الـ transaction
 * بتقفل، فالمتصل يقدر يفتح transaction لعيادة على طول. أي خطأ من القاعدة بيخرج مصنّف
 * `pdf_db_unavailable` عبر `withPdfDbFailure`.
 */
export class PgPdfClinicFinder implements PdfClinicFinder {
  /**
   * @param platform pool المنصة؛ منه `withNoTenant` بس
   */
  constructor(private readonly platform: Pick<Database, "withNoTenant">) {}

  /** @inheritdoc */
  async page(after: string | null, limit: number): Promise<readonly string[]> {
    // الاتنين بيتحققوا قبل أي query: الرقم غلط `RangeError`، والمؤشّر غلط `TypeError`.
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > PDF_CLINIC_PAGE_MAX) {
      throw new RangeError(`limit must be an integer between 1 and ${PDF_CLINIC_PAGE_MAX}`);
    }
    if (after !== null && (typeof after !== "string" || !UUID.test(after))) {
      throw new TypeError("after must be a UUID or null");
    }
    return withPdfDbFailure(() =>
      this.platform.withNoTenant(async (tx) => {
        const rows =
          after === null
            ? await tx.execute<ClinicIdRow>(
                sql`SELECT id::text FROM public.clinics ORDER BY id ASC LIMIT ${limit}`,
              )
            : await tx.execute<ClinicIdRow>(
                sql`SELECT id::text FROM public.clinics WHERE id > ${after}::uuid
                    ORDER BY id ASC LIMIT ${limit}`,
              );
        return rows.map((row) => row.id);
      }),
    );
  }
}
