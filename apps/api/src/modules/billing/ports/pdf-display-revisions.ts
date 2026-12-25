import type { Tx } from "@eyadex/db";

/** مراجعات العرض المملوكة لوحدات المصدر، داخل معاملة العيادة. */
export interface PdfPatientRevision {
  /**
   * يقرأ المراجعة بعد قفل المراجع وقبل قفل الفاتورة.
   * @param tx المعاملة المحروسة
   * @param clinicId العيادة الموثوقة
   * @param patientId المراجع
   * @returns المراجعة أو null
   */
  read(tx: Tx, clinicId: string, patientId: string): Promise<string | null>;

  /**
   * يقرأ المراجعة ويقفل صف المراجع بالـ FOR SHARE لحد ما المعاملة تخلص، فاسم المراجع مابيتغيرش
   * والـ PDF بيتسلم (ADR-0044 §6). نفس جملة `read` وزيها `FOR SHARE`.
   * @param tx المعاملة المحروسة
   * @param clinicId العيادة الموثوقة
   * @param patientId المراجع
   * @returns المراجعة أو null
   */
  lockShared(tx: Tx, clinicId: string, patientId: string): Promise<string | null>;
}

/** مراجعات العيادة والفرع دون قراءة بيانات المراجع. */
export interface PdfHeaderRevisions {
  /**
   * يقفل الفرع ثم العيادة لمنع تغير العرض أثناء القبول.
   * @param tx المعاملة المحروسة
   * @param clinicId العيادة الموثوقة
   * @param branchId فرع الفاتورة
   * @returns المراجعتان أو null
   */
  read(
    tx: Tx,
    clinicId: string,
    branchId: string,
  ): Promise<{ clinic: string; branch: string } | null>;

  /**
   * بيقرأ المراجعتان من غير أي قفل: لقراءة الحالة اللي بترشح بس ومابتسلمش حاجة (ADR-0044 §7)،
   * عشان الاستطلاع ماتقفش ورا الدفع ولا التعديل ولا كتابة الإعدادات.
   *
   * @param tx معاملة العيادة
   * @param clinicId العيادة الموثوقة
   * @param branchId فرع الفاتورة
   * @returns المراجعتان أو `null`
   */
  peek(
    tx: Tx,
    clinicId: string,
    branchId: string,
  ): Promise<{ clinic: string; branch: string } | null>;
}
