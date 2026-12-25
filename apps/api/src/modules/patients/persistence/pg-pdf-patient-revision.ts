import { sql, type Tx } from "@eyadex/db";

/** قراءة مراجعة الاسم؛ القفل يملكه مسار الفاتورة قبل استدعائها. */
export class PgPdfPatientRevision {
  async read(tx: Tx, clinicId: string, patientId: string): Promise<string | null> {
    const [row] = await tx.execute<{ revision: string }>(sql`
      SELECT pdf_display_revision::text AS revision FROM patients
      WHERE clinic_id=${clinicId} AND id=${patientId}`);
    return row?.revision ?? null;
  }

  /**
   * يقرأ المراجعة ويقفل صف المراجع بالـ FOR SHARE لحد ما المعاملة تخلص: تسليم PDF الفاتورة
   * (ADR-0044 §6) لازم يشوف نفس الاسم اللي اترسم منه. نفس جملة `read` وزيها القفل.
   *
   * @param tx معاملة العيادة
   * @param clinicId العيادة الموثوقة
   * @param patientId المراجع
   * @returns المراجعة أو null
   */
  async lockShared(tx: Tx, clinicId: string, patientId: string): Promise<string | null> {
    const [row] = await tx.execute<{ revision: string }>(sql`
      SELECT pdf_display_revision::text AS revision FROM patients
      WHERE clinic_id=${clinicId} AND id=${patientId} FOR SHARE`);
    return row?.revision ?? null;
  }
}
