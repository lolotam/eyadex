import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PdfCleanupError,
  PdfProcessError,
  type PreparedPdfLogo,
} from "@eyadex/invoice-pdf/runtime";

import { PdfCauseError } from "../domain/pdf-artifact.ts";
import { isPdfLogoBytes, pdfLogoType } from "../domain/pdf-logo.ts";

/**
 * يكتب بايتات شعار واحدة في مجلد خاص ويجهّزها للمصيّر؛ الفحص قبل أي كتابة على القرص.
 *
 * مجلد فريد `0700` تحت مجلد النظام المؤقت (بيتقرأ وقت النداء، مش وقت التحميل، عشان الاختبارات
 * والعامل يقدروا يعزّلوه)، وملف واحد `logo.png` أو `logo.jpg` بصلاحية `0600`. مفيش حاجة تانية
 * بتتكتب هنا: لا فاتورة ولا PDF صريح ولا نموذج. ملكية التنظيف تنتقل للمصيّر مع الكائن الراجع؛
 * لو الكتابة نفسها فشلت، المجلد بيتنضّف هنا قبل ما الخطأ يرجع. ولو إنشاء المجلد نفسه فشل
 * (مجلد النظام المؤقت ناقص أو مش قابل للكتابة أو مليان) مفيش مجلد اتنشأ أصلًا، فمفيش حاجة تتنضّف.
 *
 * @param bytes بايتات الشعار كما جاءت من المصدر
 * @returns الشعار الجاهز مع `dispose` اللي بيشيل الملف والمجلد
 * @throws PdfCauseError بـ `pdf_invalid_model` لو البايتات فاضية أو مش PNG/JPEG أو فوق ميجا
 * @throws PdfProcessError بـ `pdf_render_failed` لو إنشاء المجلد أو الكتابة فشلوا؛ `PdfCleanupError`
 *   لو التنظيف بعدها ما اتأكدش
 */
export async function pdfLogoFile(bytes: Uint8Array): Promise<PreparedPdfLogo> {
  const type = isPdfLogoBytes(bytes) ? pdfLogoType(bytes) : null;
  if (type === null) throw new PdfCauseError("pdf_invalid_model");
  const name = type === "image/png" ? "logo.png" : "logo.jpg";
  // mkdtemp creates the directory with 0700; the file is created exclusively with 0600.
  let root: string;
  try {
    root = await mkdtemp(join(tmpdir(), "eyadex-pdf-logo-"));
  } catch {
    // A missing, unwritable or full TMPDIR fails before any directory exists, so there is nothing
    // to discard; left raw, the errno would be classified as an unmapped failure.
    throw new PdfProcessError("pdf_render_failed");
  }
  const path = join(root, name);
  try {
    await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
  } catch {
    await discard(root, path);
    throw new PdfProcessError("pdf_render_failed");
  }
  return { root, name, dispose: () => discard(root, path) };
}

/**
 * يشيل الملف ثم المجلد، ويرمي `PdfCleanupError` لو ما قدرش يتأكد إن الاتنين راحوا: مجلد لسه
 * فيه حاجة (أو مسح فشل) مورد خاص ممكن يفضل، والمصيّر ما ياخدش شغل تاني بعده.
 */
async function discard(root: string, path: string): Promise<void> {
  try {
    await unlink(path).catch((error: NodeJS.ErrnoException) => {
      // A write that never created the file leaves nothing to remove.
      if (error.code !== "ENOENT") throw error;
    });
    await rmdir(root);
  } catch {
    throw new PdfCleanupError();
  }
}
