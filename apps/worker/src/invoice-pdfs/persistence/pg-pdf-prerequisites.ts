import { sql, type Database, type DispatcherOutbox, type Tx } from "@eyadex/db";
import { ConfigurationError } from "@eyadex/observability";

import { PdfPrerequisiteError } from "../rendering/pdf-runtime-prerequisites.ts";
import { verifyPdfBaseline } from "./pg-pdf-prerequisites-catalog.ts";

/** روابط القاعدة التلاتة اللي العامل بيدخل بيها؛ لازم التلاتة يشاوروا على نفس القاعدة. */
export interface PdfDatabaseUrls {
  /** رابط `eyadex_app`. */
  readonly app: string;
  /** رابط `eyadex_platform`. */
  readonly platform: string;
  /** رابط `eyadex_dispatcher`. */
  readonly dispatcher: string;
}

const DATABASE_VARIABLES = ["DATABASE_URL", "PLATFORM_DATABASE_URL", "DISPATCHER_DATABASE_URL"];

interface DatabaseTarget {
  readonly host: string;
  readonly port: string;
  readonly name: string;
  readonly queryHost: string;
}

/**
 * بيحلّ الرابط لأربع حقائق بس: المضيف صغير، والمنفذ (5432 لو ناقص)، واسم القاعدة بعد فك
 * الترميز، ومتغيّر `host` من الـ query لو موجود. أي حاجة تانية — مستخدم ولا كلمة سر ولا
 * parameter تاني — ما بتتقارن ولا بتتحفظ. رابط مش `postgres` أو من غير مضيف ولا قاعدة بيرجع
 * `null`.
 */
function databaseTarget(url: unknown): DatabaseTarget | null {
  if (typeof url !== "string") return null;
  try {
    const parsed = new URL(url);
    const name = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
    if (
      (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") ||
      parsed.hostname === "" ||
      name === ""
    ) {
      return null;
    }
    return {
      host: parsed.hostname.toLowerCase(),
      port: parsed.port || "5432",
      name,
      queryHost: parsed.searchParams.get("host") ?? "",
    };
  } catch {
    return null;
  }
}

/**
 * بيرفض التشغيل إلا لما الروابط التلاتة (`DATABASE_URL` و`PLATFORM_DATABASE_URL` و
 * `DISPATCHER_DATABASE_URL`) يشاوروا على نفس القاعدة، بعد التطبيع: المضيف صغير، والمنفذ
 * الافتراضي 5432، واسم القاعدة بعد فك الترميز، ومتغيّر `host` من الـ query لو موجود.
 *
 * الرابط الغلط أو المختلف بيرمي `ConfigurationError` بأسماء المتغيّرات التلاتة وبس: ولا
 * مضيف ولا منفذ ولا قيمة من الرابط بتوصل لأي رسالة.
 *
 * @param urls روابط الأدوار التلاتة
 * @throws ConfigurationError لو أي رابط مش سليم أو الأهداف مختلفة
 */
export function assertSamePdfDatabase(urls: PdfDatabaseUrls): void {
  const app = databaseTarget(urls.app);
  const platform = databaseTarget(urls.platform);
  const dispatcher = databaseTarget(urls.dispatcher);
  const same = (other: DatabaseTarget | null): boolean =>
    app !== null &&
    other !== null &&
    app.host === other.host &&
    app.port === other.port &&
    app.name === other.name &&
    app.queryHost === other.queryHost;
  if (!same(platform) || !same(dispatcher)) {
    throw new ConfigurationError("worker", DATABASE_VARIABLES);
  }
}

/**
 * بيتأكد إن القاعدة على خط الأساس اللي الكود اتكتب له (0077 و0078) قبل ما العامل يمسك أول مهمة
 * PDF (ADR-0043 §3): التطبيع بتاع الروابط الأول، وبعدين قراءات القاموس للقراءة فقط من دور
 * `eyadex_app`، وبعدين قراءة `clinics` من دور `eyadex_platform`، وبعدين `ping` الـ dispatcher.
 *
 * القراءات بتتحل من الـ pool نفسه، فالدور بيتأكد عليه جوه كل transaction: pool على دور غلط
 * بيترفض حتى لو كل الحقائق صح، لأن صلاحيات الأدوار التانية بتنقرا بالاسم من أي دور.
 *
 * @param db pool على دور `eyadex_app`
 * @param platform pool على دور `eyadex_platform`
 * @param dispatcher outbox الـ dispatcher
 * @param urls روابط الأدوار التلاتة
 * @throws ConfigurationError لو الروابط مختلفة (من `assertSamePdfDatabase`، قبل أي اتصال)
 * @throws PdfPrerequisiteError بمرحلة `database` لأي حقيقة ناقصة أو مختلفة أو خطأ SQL أو
 *   فشل في فحص المنصة أو الـ dispatcher
 */
export async function verifyPdfDatabase(
  db: Pick<Database, "withNoTenant">,
  platform: Pick<Database, "withNoTenant">,
  dispatcher: Pick<DispatcherOutbox, "ping">,
  urls: PdfDatabaseUrls,
): Promise<void> {
  assertSamePdfDatabase(urls);
  try {
    await db.withNoTenant(async (tx) => {
      await requireRole(tx, "eyadex_app");
      await verifyPdfBaseline(tx);
    });
    await platform.withNoTenant(async (tx) => {
      await requireRole(tx, "eyadex_platform");
      await tx.execute(sql`SELECT id FROM public.clinics LIMIT 0`);
    });
    await dispatcher.ping();
  } catch {
    throw new PdfPrerequisiteError("database");
  }
}

/** بيتأكد إن الـ transaction مفتوحة على الدور المتوقَّع بالظبط، من غير أي صلاحية زايدة. */
async function requireRole(tx: Tx, role: "eyadex_app" | "eyadex_platform"): Promise<void> {
  const rows = await tx.execute<{ readonly db_role: string }>(
    sql`SELECT current_user::text AS db_role`,
  );
  if (rows[0]?.db_role !== role) {
    throw new PdfPrerequisiteError("database");
  }
}
