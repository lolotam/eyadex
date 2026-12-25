import { sql, type Database } from "@eyadex/db";

import {
  pdfClinicEligible,
  type PdfClinicEligibility as PdfClinicFacts,
} from "../domain/pdf-clinic-eligibility.ts";
import type {
  PdfClinicEligibility,
  PdfClinicEligibilityAnswer,
} from "../ports/pdf-clinic-eligibility.ts";
import { withPdfDbFailure } from "./pg-pdf-db-failure.ts";

interface EligibilityRow {
  readonly status: string;
  readonly subscription_active: boolean;
  readonly finance_enabled: boolean;
}

/**
 * قارئ أهلية العيادة على PostgreSQL؛ غير مسجل في تركيب العامل الحالي.
 *
 * جملة واحدة جوه نطاق العيادة، من غير أي قفل، بتقرا من `clinics` وصف `finance` في
 * `clinic_features` بس: مفيش عمود مراجع ولا فاتورة بيتلم قبل ما الأهلية تتقر. الاشتراك
 * بيتقارن بساعة القاعدة، وصف وحدة ناقص معناه المالية مقفولة. عيادة الدور ما يقدرش يشوفها
 * (صف ناقص تحت RLS) بترجّع `ineligible`، مش خطأ.
 */
export class PgPdfClinicEligibility implements PdfClinicEligibility {
  constructor(private readonly db: Database) {}

  async eligible(clinicId: string): Promise<PdfClinicEligibilityAnswer> {
    return withPdfDbFailure(() =>
      this.db.withTenant(clinicId, async (tx) => {
        const [row] = await tx.execute<EligibilityRow>(sql`SELECT c.status,
            (c.expires_at>clock_timestamp()) AS subscription_active,
            COALESCE((SELECT f.enabled FROM clinic_features f
              WHERE f.clinic_id=c.id AND f.module='finance'),false) AS finance_enabled
          FROM clinics c WHERE c.id=${clinicId}`);
        const facts: PdfClinicFacts | null =
          row === undefined
            ? null
            : {
                status: row.status,
                subscriptionActive: row.subscription_active,
                financeEnabled: row.finance_enabled,
              };
        return pdfClinicEligible(facts) ? "eligible" : "ineligible";
      }),
    );
  }
}
