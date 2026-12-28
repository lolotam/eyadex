import { sql, type Database, type Tx } from "@eyadex/db";
import { verifyPdfBaseline } from "@eyadex/db/pdf-prerequisites-catalog";
import { ConfigurationError } from "@eyadex/observability";

/** الدور الوحيد اللي معاملة الـ API بتتفتح عليه؛ أي دور تاني معناه الرابط غلط. */
const API_ROLE = "eyadex_app";

/**
 * بيثبت إن قاعدة الـ API على خط الأساس اللي مسارات PDF الفواتير اتكتبت له (0077 و0078) قبل ما
 * الـ API يبدأ يستمع (ADR-0044). معاملة واحدة من غير عيادة على الـ pool الموجود بس: الدور لازم
 * يكون `eyadex_app` بالظبط، وبعدين قراءات القاموس التمانية اللي العامل بيثبت بيها. مفيش صف عيادة
 * بيتقرا ولا pool تاني بيفتح ولا إعداد جلسة بيتغيّر.
 *
 * أي فشل — دور غلط، حقيقة ناقصة أو مختلفة، خطأ SQL، جلسة أو commit — بيرجع `ConfigurationError`
 * جديد باسم `DATABASE_URL` وبس، من غير سبب: خطأ القاعدة بيكمل فيه الـ SQL وأسماء العلاقات.
 *
 * @param db الـ `Database` بتاع الـ API؛ ما بيتستخدم منه غير `withNoTenant`
 * @returns وعد بيقف لما الإثبات ينجح
 * @throws ConfigurationError لو الدور مش `eyadex_app` أو القاعدة مش على خط الأساس أو القراءة فشلت
 */
export async function verifyInvoicePdfApiDatabase(
  db: Pick<Database, "withNoTenant">,
): Promise<void> {
  try {
    // الـ await بيغطي قفل المعاملة نفسه كمان: فشل الـ commit بعد آخر قراءة فشل للإثبات برضه.
    await db.withNoTenant(async (tx) => {
      await requireApiRole(tx);
      await verifyPdfBaseline(tx);
    });
  } catch {
    throw new ConfigurationError("API", ["DATABASE_URL"]);
  }
}

/** الدور المتفعّل في المعاملة لازم يكون `eyadex_app` بالظبط؛ الرسالة الثابتة دي مش بتطلع بره. */
async function requireApiRole(tx: Tx): Promise<void> {
  const rows = await tx.execute<{ readonly db_role: string }>(
    sql`SELECT current_user::text AS db_role`,
  );
  if (rows[0]?.db_role !== API_ROLE) throw new Error("pdf_database_role_invalid");
}
