import type { FieldRef } from "@eyadex/secrets";

/** مخزن أثر PDF المنطقي اللي بيتختم لصالحه (ADR-0040): محاولة رفع واحدة. */
const SEAL_TABLE = "invoice_pdf_upload_attempts";
const SEAL_COLUMN = "content";

/** معرّف canonical صغير: الشكل اللي `uuid::text` بيطلّعه، بلا حروف كبيرة ولا شرطات زايدة. */
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * يبني مرجع الختم اللي الأثر بيتختم لصالحه: المهمة ومحاولة الرفع، ومعرّف الأثر جاي بعدها.
 *
 * المرجع جزء من البيانات المصدَّقة (`table:column:clinicId:rowId`)، فأثر عيادة ما يفتحش
 * كأثر عيادة تانية، ولا كمجال طبي أو تصدير مالي، ولا أثر مكان أثر تاني في نفس العيادة.
 * المعرفان الاتنين موجودين قبل أول `PUT`، فالكاتب بيعرف مكانه قبل ما أي بايت يتختم.
 *
 * @param jobId معرّف مهمة PDF
 * @param uploadId معرّف محاولة الرفع
 * @returns المرجع الثابت لأثر هذه المحاولة
 * @throws TypeError لو أي من المعرّفين مش UUID صغير بالشكل اللي القاعدة بتخزّنه
 */
export function pdfSealRef(jobId: string, uploadId: string): FieldRef {
  if (typeof jobId !== "string" || !CANONICAL_UUID.test(jobId)) {
    throw new TypeError("invalid_pdf_seal_ref");
  }
  if (typeof uploadId !== "string" || !CANONICAL_UUID.test(uploadId)) {
    throw new TypeError("invalid_pdf_seal_ref");
  }
  return Object.freeze({ table: SEAL_TABLE, column: SEAL_COLUMN, rowId: `${jobId}/${uploadId}` });
}
