import { sql, type Tx } from "@eyadex/db";

import type { PdfPublishFacts } from "../domain/pdf-publish-check.ts";
import type { PdfPublishJob, PdfPublishSources } from "../ports/pdf-artifact-ledger.ts";

/**
 * حقائق المصادر كما قُرئت بعد الأقفال. كل عمود مصدر بيرجع `null` لو صفه مش موجود (أو مش مرئي
 * تحت RLS)، فغياب الصف بيُسجَّل كحقيقة `null` ومش كخطأ.
 */
interface PublishFactRow {
  readonly patient_revision: string | null;
  readonly invoice_patient_id: string | null;
  readonly invoice_branch_id: string | null;
  readonly invoice_version: number | null;
  readonly branch_revision: string | null;
  readonly status: string;
  readonly subscription_active: boolean;
  readonly clinic_revision: string;
  readonly finance_enabled: boolean;
}

/**
 * يقفل مصادر النشر `FOR SHARE` بالترتيب اللي القبول بياخد به أقفاله: المراجع، الفاتورة، الفرع،
 * ثم العيادة — كل واحد في جملة واحدة بدن أي قيمة ولا ساعة.
 *
 * `FOR SHARE` بيمنع تحديث الاسم أو البراندنج أو الحالة اللي بيزوّد `pdf_display_revision` من غير
 * ما يُسلسل فواتير تانية في نفس العيادة (`FOR UPDATE` كان بيعمل كده)، و`FOR KEY SHARE` ما كانش
 * بيمنعهم أصلًا. القفل مش شرط وجود: الصف الناقص مش خطأ هنا، بيتسجَّل `null` وقت قراءة الحقائق.
 *
 * @param tx معاملة العيادة
 * @param job هوية التأجير
 * @param sources المراجع والفرع اللي الرسم اتعمل عليهم
 */
export async function lockPublishSources(
  tx: Tx,
  job: PdfPublishJob,
  sources: PdfPublishSources,
): Promise<void> {
  await tx.execute(sql`SELECT id FROM patients
    WHERE clinic_id=${job.clinicId} AND id=${sources.patientId}::uuid FOR SHARE`);
  await tx.execute(sql`SELECT id FROM invoices
    WHERE clinic_id=${job.clinicId} AND id=${job.invoiceId}::uuid FOR SHARE`);
  await tx.execute(sql`SELECT id FROM branches
    WHERE clinic_id=${job.clinicId} AND id=${sources.branchId}::uuid FOR SHARE`);
  await tx.execute(sql`SELECT id FROM clinics WHERE id=${job.clinicId}::uuid FOR SHARE`);
}

/**
 * يقرأ حقائق النشر بعد ما المعاملة خدت كل قفل بتاخده — المصادر الأربعة، صف المهمة، وصف محاولة
 * الرفع — في جملة واحدة ومش بيقارن حاجة.
 *
 * السبب إن أي قيمة أو ساعة تتحسب قبل انتظار قفل بتبقى من وقت قبل الانتظار ده: لما المعاملة
 * التانية تكون قفلت الصف من غير ما تعدّله، PostgreSQL مش بيعيد حساب جملة القفل، فالقيمة
 * اللي راجعت منها بتتكلم عن لحظة قديمة. القراءة منفصلة وبعد كل الأقفال، فكل حاجة هنا شافتها
 * المعاملة بعد آخر انتظار. الاشتراك بيتقارن بـ `clock_timestamp()` هنا، وصف `clinic_features`
 * بيتقرا بعد قفل العيادة بس، لأن المنصة بتاخد `clinics FOR UPDATE` قبل ما تغيّر الوحدات؛ صف
 * الوحدة الناقص معناه إن المالية مقفولة.
 *
 * @param tx معاملة العيادة
 * @param job هوية التأجير
 * @param sources المراجع والفرع اللي الرسم اتعمل عليهم وبادئة الـ renderer الموثوقة
 * @returns الحقائق، أو `null` لو صف العيادة نفسه مش موجود — ومهمة ما تقدرش توجد من غير عيادتها
 */
export async function readPublishFacts(
  tx: Tx,
  job: PdfPublishJob,
  sources: PdfPublishSources,
): Promise<PdfPublishFacts | null> {
  const [row] = await tx.execute<PublishFactRow>(sql`SELECT p.pdf_display_revision::text
      AS patient_revision,
    i.patient_id::text AS invoice_patient_id, i.branch_id::text AS invoice_branch_id,
    i.version AS invoice_version, b.pdf_display_revision::text AS branch_revision,
    c.status, (c.expires_at>clock_timestamp()) AS subscription_active,
    c.pdf_display_revision::text AS clinic_revision,
    COALESCE((SELECT f.enabled FROM clinic_features f
      WHERE f.clinic_id=c.id AND f.module='finance'),false) AS finance_enabled
    FROM clinics c
    LEFT JOIN patients p ON p.clinic_id=c.id AND p.id=${sources.patientId}::uuid
    LEFT JOIN invoices i ON i.clinic_id=c.id AND i.id=${job.invoiceId}::uuid
    LEFT JOIN branches b ON b.clinic_id=c.id AND b.id=${sources.branchId}::uuid
    WHERE c.id=${job.clinicId}`);
  if (row === undefined) return null;
  // The three invoice columns come from one joined row, so they are null together or set together.
  return {
    clinic: {
      status: row.status,
      subscriptionActive: row.subscription_active,
      financeEnabled: row.finance_enabled,
      revision: row.clinic_revision,
    },
    patient: row.patient_revision === null ? null : { revision: row.patient_revision },
    branch: row.branch_revision === null ? null : { revision: row.branch_revision },
    invoice:
      row.invoice_version === null
        ? null
        : {
            patientId: row.invoice_patient_id!,
            branchId: row.invoice_branch_id!,
            version: row.invoice_version,
          },
    job: { invoiceVersion: job.invoiceVersion, renderRevision: job.renderRevision },
    rendered: { patientId: sources.patientId, branchId: sources.branchId },
    rendererRevision: sources.rendererRevision,
  };
}
