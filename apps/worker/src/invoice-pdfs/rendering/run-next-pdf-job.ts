import type { LeasedPdfJob, PdfJobStore } from "../ports/pdf-job-store.ts";
import type { PdfModelRenderer } from "../ports/pdf-model-renderer.ts";

// Shared by callers across clinics. Only the worker serializes leases, not the API runtime.
const active = new WeakSet<PdfModelRenderer>();

/**
 * يحجز مهمة واحدة فقط للمصيّر، ويمنع الحجز المتداخل حتى انتهاء التنفيذ والتنظيف.
 * لا تستهلك حالتا الانشغال والتوقف محاولة ولا تُكتبان في سجل المهام.
 *
 * @param renderer نسخة العامل المخصصة لهذا المسار
 * @param store مخزن الحجز الخاص بمهام الفواتير
 * @param clinicId معرّف العيادة المصرّح بمعالجتها
 * @param execute ينفّذ المهمة وينتظر انتهاء الرسم والتنظيف قبل الرجوع
 * @returns حالة الحجز أو اكتمال التنفيذ، ويمرر أخطاء المهمة دون تغيير
 */
export async function runNextPdfJob(
  renderer: PdfModelRenderer,
  store: Pick<PdfJobStore, "claimNext">,
  clinicId: string,
  execute: (job: LeasedPdfJob, renderer: PdfModelRenderer) => Promise<void>,
): Promise<"retired" | "busy" | "empty" | "processed"> {
  if (renderer.retired) return "retired";
  if (active.has(renderer)) return "busy";
  active.add(renderer);
  try {
    const claim = await store.claimNext(clinicId);
    if (claim.kind === "empty") return "empty";
    await execute(claim.job, renderer);
    return "processed";
  } finally {
    active.delete(renderer);
  }
}
