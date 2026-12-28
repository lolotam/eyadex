import { sql, type Tx } from "@eyadex/db";

/** قفل العرض بترتيب الفرع ثم العيادة؛ لا وصول لبيانات المراجع. */
export class PgPdfHeaderRevisions {
  async read(tx: Tx, clinicId: string, branchId: string) {
    const [branch] = await tx.execute<{ revision: string }>(sql`
      SELECT pdf_display_revision::text AS revision FROM branches
      WHERE clinic_id=${clinicId} AND id=${branchId} FOR SHARE`);
    if (!branch) return null;
    const [clinic] = await tx.execute<{ revision: string }>(sql`
      SELECT pdf_display_revision::text AS revision FROM clinics
      WHERE id=${clinicId} FOR SHARE`);
    return clinic ? { clinic: clinic.revision, branch: branch.revision } : null;
  }

  /**
   * بيقرأ المراجعتين في جملة واحدة من غير قفل؛ الاستطلاع مابتسلمش ملف فمالوش حق يقفل حاجة.
   *
   * @param tx معاملة العيادة
   * @param clinicId العيادة الموثوقة
   * @param branchId فرع الفاتورة
   * @returns المراجعتان أو `null`
   */
  async peek(
    tx: Tx,
    clinicId: string,
    branchId: string,
  ): Promise<{ clinic: string; branch: string } | null> {
    const [row] = await tx.execute<{ clinic: string; branch: string }>(sql`
      SELECT c.pdf_display_revision::text AS clinic, b.pdf_display_revision::text AS branch
      FROM branches b JOIN clinics c ON c.id = b.clinic_id
      WHERE b.clinic_id = ${clinicId} AND b.id = ${branchId} AND c.id = ${clinicId}`);
    return row ?? null;
  }
}
