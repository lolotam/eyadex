import { sql, type Tx } from "@eyadex/db";

/**
 * جمل القفل اللي مسح الأدلة ومرحلة الانتهاء بياخدوا بيها صفوف مهمة واحدة، كل جملة في
 * جدول واحد وبالترتيب: المهمة، ثم محاولة الرفع، ثم الأثر — نفس ترتيب النشر، فمسح ونشر
 * على نفس المهمة ما بيوقعوش في قفل متبادل.
 *
 * كل جملة قفل صافي: `SELECT id … FOR UPDATE` من غير أي قيمة ولا ساعة، لأن أي تعبير بيتحسب
 * قبل ما القفل يتاخد بيتكلم عن وقت قبل الانتظار (`lockLiveRow` في `pg-pdf-fence.ts`). القيم
 * بتتقرا في جملة الحقائق بعد كل الأقفال. القفل عادي مش `SKIP LOCKED`: المسح التاني بيستنّى
 * وبعدين بيقرا اللي الأول تركه، فما فيش مسحين بيبدأوا حذف نفس الصف؛ وحذف بدأ ممكن الاتنين
 * يكمّلوه.
 *
 * صف مش مرئي تحت نطاق العيادة (أو مش موجود) بيرجع `false`، ومش خطأ: من غير سياق = صفر صفوف.
 */

/**
 * يقرأ `job_id` لمحاولة رفع من غير قفل. هو أول اسم لازم يُعرف، لأن صف المهمة هو اللي
 * بيتقفل قبل صف المحاولة، و`eyadex_app` ما بيوصلش لعمود `job_id` بالكتابة، فما بيتغيّرش
 * بين القراءة دي وقفل المحاولة.
 *
 * @param tx معاملة العيادة
 * @param clinicId معرّف العيادة
 * @param uploadId معرّف محاولة الرفع
 * @returns `job_id`، أو `undefined` لو المحاولة مش موجودة تحت النطاق
 */
export async function readPdfUploadJobId(
  tx: Tx,
  clinicId: string,
  uploadId: string,
): Promise<string | undefined> {
  const [row] = await tx.execute<{ job_id: string }>(sql`SELECT job_id::text
    FROM invoice_pdf_upload_attempts WHERE clinic_id=${clinicId} AND id=${uploadId}::uuid`);
  return row?.job_id;
}

/**
 * يقفل صف المهمة `FOR UPDATE`.
 *
 * @param tx معاملة العيادة
 * @param clinicId معرّف العيادة
 * @param jobId معرّف المهمة
 * @returns `true` لو الصف اتقفل
 */
export async function lockPdfJob(tx: Tx, clinicId: string, jobId: string): Promise<boolean> {
  const rows = await tx.execute(sql`SELECT id FROM invoice_pdf_jobs
    WHERE clinic_id=${clinicId} AND id=${jobId}::uuid FOR UPDATE`);
  return rows.length === 1;
}

/**
 * يقفل صف محاولة الرفع `FOR UPDATE`، من ضمن صفوف مهمته.
 *
 * @param tx معاملة العيادة
 * @param clinicId معرّف العيادة
 * @param jobId معرّف المهمة
 * @param uploadId معرّف محاولة الرفع
 * @returns `true` لو الصف اتقفل
 */
export async function lockPdfUpload(
  tx: Tx,
  clinicId: string,
  jobId: string,
  uploadId: string,
): Promise<boolean> {
  const rows = await tx.execute(sql`SELECT id FROM invoice_pdf_upload_attempts
    WHERE clinic_id=${clinicId} AND id=${uploadId}::uuid AND job_id=${jobId}::uuid FOR UPDATE`);
  return rows.length === 1;
}

/**
 * يقفل الأثر اللي بيرجع لمحاولة رفع (`invoice_pdf_artifact_attempt`)؛ للمحاولة أثر واحد
 * على الأكثر، وممكن مفيش.
 *
 * @param tx معاملة العيادة
 * @param clinicId معرّف العيادة
 * @param jobId معرّف المهمة
 * @param uploadId معرّف محاولة الرفع
 * @returns `true` لو فيه أثر اتقفل
 */
export async function lockPdfArtifactOfUpload(
  tx: Tx,
  clinicId: string,
  jobId: string,
  uploadId: string,
): Promise<boolean> {
  const rows = await tx.execute(sql`SELECT id FROM invoice_pdf_artifacts
    WHERE clinic_id=${clinicId} AND job_id=${jobId}::uuid AND upload_id=${uploadId}::uuid
    FOR UPDATE`);
  return rows.length === 1;
}

/**
 * يقفل أثرًا بمعرّفه، من ضمن صفوف مهمته.
 *
 * @param tx معاملة العيادة
 * @param clinicId معرّف العيادة
 * @param jobId معرّف المهمة
 * @param artifactId معرّف الأثر
 * @returns `true` لو الصف اتقفل
 */
export async function lockPdfArtifact(
  tx: Tx,
  clinicId: string,
  jobId: string,
  artifactId: string,
): Promise<boolean> {
  const rows = await tx.execute(sql`SELECT id FROM invoice_pdf_artifacts
    WHERE clinic_id=${clinicId} AND job_id=${jobId}::uuid AND id=${artifactId}::uuid FOR UPDATE`);
  return rows.length === 1;
}

/**
 * يقفل محاولة الرفع اللي الأثر بيسمّيها في `upload_id` — مش محاولة المرشّح — عشان ترتيب
 * القفل يفضل مهمة ثم محاولة ثم أثر حتى في مرحلة الانتهاء. `upload_id` ما بيتكتبش من
 * `eyadex_app`، فالقراءة بدون قفل كافية. القفل على المحاولة بس؛ الأثر بيتقفل بعدها.
 *
 * @param tx معاملة العيادة
 * @param clinicId معرّف العيادة
 * @param jobId معرّف المهمة
 * @param artifactId معرّف الأثر
 * @returns `true` لو المحاولة اتقفلت
 */
export async function lockPdfUploadOfArtifact(
  tx: Tx,
  clinicId: string,
  jobId: string,
  artifactId: string,
): Promise<boolean> {
  const rows = await tx.execute(sql`SELECT id FROM invoice_pdf_upload_attempts
    WHERE clinic_id=${clinicId} AND job_id=${jobId}::uuid AND id=(SELECT upload_id
      FROM invoice_pdf_artifacts WHERE clinic_id=${clinicId} AND job_id=${jobId}::uuid
        AND id=${artifactId}::uuid) FOR UPDATE`);
  return rows.length === 1;
}
