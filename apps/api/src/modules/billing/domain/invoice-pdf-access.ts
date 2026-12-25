import type { InvoicePdfAccessReader } from "../ports/invoice-pdf-access.ts";
import type { BillingActor } from "./billing-actor.ts";
import { pdfSubscriptionBlocked } from "./pdf-delivery.ts";
import { viewReach, type ViewReach } from "./invoice-reach.ts";

/** لقطة التفويض اللي قارئ الوصول بيرجّعها، من غير `null`. */
export type InvoicePdfAccessFacts = NonNullable<
  Awaited<ReturnType<InvoicePdfAccessReader["read"]>>
>;

/** كود الرفض بأول سبب يطبق، وبنفس كود الجواب اللي بيرجع للعميل. */
export type InvoicePdfAccessRefusal =
  "account_disabled" | "subscription_blocked" | "module_disabled" | "forbidden";

/** قرار التفويض: الرفض بكوده، أو الفاعل بنطاق عرضه المقروءين دلوقتي من غير كاش. */
export type InvoicePdfAccessDecision =
  | { readonly refusal: InvoicePdfAccessRefusal }
  | { readonly actor: BillingActor; readonly reach: ViewReach };

/**
 * ستة فحوصات التفويض بترتيبها (ADR-0044 §3 و§8): العضوية، الاشتراك بالساعة المحقونة، الاشتراك
 * بساعة قاعدة البيانات، موديول المالية، الدور، ومفتاح عرض الفواتير. كل قراءة جديدة، ومفيش صلاحية
 * من كاش الـ guard بتعدّي للقرار. بترجع كود رفض مش خطأ إطار شغل، عشان كل مسارات PDF الفاتورة
 * تستخدم القرار ده زي ما هو.
 *
 * @param actor الفاعل زي ما الـ guard حلّه
 * @param access لقطة التفويض المقروءة دلوقتي، أو `null` لو مفيش عضوية
 * @param now الوقت المحقون: أول فحص للاشتراك، وساعة قاعدة البيانات هي الأخير
 * @returns الرفض بكوده، أو الفاعل الحالي ونطاق عرضه
 */
export function decideInvoicePdfAccess(
  actor: BillingActor,
  access: InvoicePdfAccessFacts | null,
  now: Date,
): InvoicePdfAccessDecision {
  if (access === null || !access.active || access.membershipId !== actor.membershipId)
    return { refusal: "account_disabled" };
  if (pdfSubscriptionBlocked(access.clinicStatus, access.expiresAt, now))
    return { refusal: "subscription_blocked" };
  if (!access.subscriptionActive) return { refusal: "subscription_blocked" };
  if (!access.financeEnabled) return { refusal: "module_disabled" };
  if (!access.roleActive) return { refusal: "forbidden" };
  const current: BillingActor = {
    ...actor,
    permissions: access.permissions,
    member: access.allBranches ? { all: true } : { all: false, branchIds: access.branchIds },
  };
  const reach = viewReach(current);
  return reach === null ? { refusal: "forbidden" } : { actor: current, reach };
}
