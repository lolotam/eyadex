/** خيارات الكتابة؛ كل نداء بيحدد اللي يمشي على قاعدة مفتاحه، ومن غيرها الكتابة زي ما كانت. */
export interface BlobPutOptions {
  /**
   * المفتاح بيتكتب مرة واحدة بس: لو موجود المخزن بيرفض من غير ما يلمس اللي تحته، و`put` بترمي
   * `BlobStoreAnswerError` (`upload`، `status 412`). المخزن هو اللي بيحكم في نفس طلب الكتابة، مش
   * فحص وبعده كتابة، فمفيش طلبين على نفس المفتاح ينجحوا مع بعض.
   */
  readonly onlyIfAbsent: true;
}

/**
 * المخزن الخاص (spec §6؛ finance §3.3): مرفقات المراجعين، والـ API بيشفّرها قبل `put` وبيفكها بعد
 * `get` فالمخزن عمره ما بيشوف نص صريح، ولوجو العيادة (مش بيانات مراجع، بيتخزن زي ما هو). المفتاح
 * مافيهوش اسم ملف ولا بيانات مراجع. مفيش مسح. الربط في `medical.module.ts` و`billing.module.ts`.
 */
export interface BlobStore {
  /**
   * يخزّن البايتات تحت المفتاح؛ أي رد مش متوقع من المخزن بيرمي، عمره ما بيعدّي بصمت. ومن غير
   * `options` الكتابة التانية على نفس المفتاح بتشيل اللي قبلها.
   *
   * @param key `clinic/<clinicId>/<attachmentId>`
   * @param bytes الظرف المشفّر
   * @param options `onlyIfAbsent` للوجو: مفتاح العيادة لازم يفضل زي ما اتخزن أول مرة
   * @returns بيخلص لما المخزن يأكد
   * @throws BlobStoreAnswerError لو `onlyIfAbsent` والمفتاح موجود من قبل
   */
  put(key: string, bytes: Buffer, options?: BlobPutOptions): Promise<void>;

  /**
   * يرجّع البايتات اللي اتخزنت تحت المفتاح بالظبط؛ مش موجودة أو رد غلط = خطأ.
   *
   * @param key `clinic/<clinicId>/<attachmentId>`
   * @returns الظرف المشفّر
   */
  get(key: string): Promise<Buffer>;
}

/** رد غير متوقع من المخزن؛ التفاصيل ثابتة عشان ما تسرّبش المفتاح أو اسم الحاوية. */
export class BlobStoreAnswerError extends Error {
  constructor(
    readonly operation: "upload" | "download",
    readonly detail: string,
  ) {
    super(`Blob store ${operation}: ${detail}`);
    this.name = "BlobStoreAnswerError";
  }
}
