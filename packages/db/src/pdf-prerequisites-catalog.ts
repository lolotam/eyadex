import { sql } from "drizzle-orm";
import type { Tx } from "./tenant.ts";

type Query = Parameters<Tx["execute"]>[0];

/** صف نتيجة قراءة واحدة: `ok` بتبقى `true` بس لو كل حقائق القراءة زي خط الأساس. */
interface Row {
  readonly ok: boolean | null;
}

/** القاعدة مش على خط الأساس أو قراءتها فشلت: رسالة ثابتة بلا `cause` ولا SQL (ADR-0043 §3). */
export class PdfBaselineError extends Error {
  override readonly name = "PdfBaselineError";

  constructor() {
    super("pdf_baseline_invalid");
  }
}

/**
 * فحص من قراءة واحدة: أي قيمة غير `true` — حتى `null` من صف ناقص أو من دالة على كائن مش موجود —
 * وقراءة بتعتّر أو بترمي، كلهم `PdfBaselineError` جديد، وخطأ القراءة (نصّه فيه الـ SQL) ما
 * بيتسلسلش.
 */
const baselineCheck =
  (query: Query) =>
  async (tx: Tx): Promise<void> => {
    let rows: Row[] = [];
    try {
      rows = await tx.execute<Row>(query);
    } catch {
      // القراءة اللي فشلت صف فاضي: القاعدة مش معروفة، فما تتفترضش مطابقة، وخطأها ما بيتسلسلش.
    }
    if (rows[0]?.ok !== true) throw new PdfBaselineError();
  };

const LEDGER_TABLES = [
  "invoice_pdf_jobs",
  "invoice_pdf_upload_attempts",
  "invoice_pdf_artifacts",
] as const;

/** أسماء جداول الدليل كقائمة مربوطة، عشان كل قراءة تسمّي نفس الجداول من مصدر واحد. */
const ledgerNames = sql.join(
  LEDGER_TABLES.map((table) => sql`${table}`),
  sql`, `,
);

/**
 * الدور من غير `DELETE` على مستوى الجدول، ومن غير `SELECT` ولا `INSERT` ولا `UPDATE` لا على
 * الجدول كله ولا على عمود واحد. `has_table_privilege` بيشوف منح الجدول بس وبيرجع
 * `false` مع `GRANT SELECT (عمود)`، فالتلاتة التانيين بيوقفهم `has_any_column_privilege` بس
 * (ADR-0043 §3).
 *
 * @param role الدور كجزء SQL ثابت: `'eyadex_app'`، أو `to_regrole(...)::oid`، أو `0::oid` لـ `PUBLIC`
 * @returns الشرطين مربوطين بـ `AND`، وبيقيَّموا على `c.oid`
 */
const noTableOrColumnAccess = (role: Query) => sql`
  NOT has_table_privilege(${role}, c.oid, 'DELETE')
  AND NOT has_any_column_privilege(${role}, c.oid, 'SELECT,INSERT,UPDATE')`;

/**
 * جداول الدليل التلاتة (0077 و0078): جداول عادية بـ RLS مفروض، `eyadex_app` بيقرا وبيكتب ومن غير
 * `DELETE`، و`eyadex_pdf_retention` بيقرا وبيمسح بس: `SELECT` و`DELETE` على الجدول، ومن غير
 * `INSERT` ولا `UPDATE` لا على الجدول ولا على أي عمود. وعلى التلاتة: ولا دور تاني من أدوار التشغيل
 * ولا `PUBLIC` عنده `DELETE` على مستوى الجدول، ولا `SELECT` ولا `INSERT` ولا `UPDATE` لا على الجدول
 * ولا على أي عمود (`noTableOrColumnAccess`). الدور `eyadex_pdf_retention` بيتحل بـ `to_regrole`،
 * فقاعدة 0077 المعزولة بترجع `null` بدل ما ترمي.
 */
const requireLedgerTables = baselineCheck(sql`
  SELECT count(*) = ${LEDGER_TABLES.length} AND count(*) FILTER (WHERE
    c.relkind = 'r' AND c.relrowsecurity AND c.relforcerowsecurity
    AND has_table_privilege('eyadex_app', c.oid, 'SELECT')
    AND has_table_privilege('eyadex_app', c.oid, 'INSERT')
    AND NOT has_table_privilege('eyadex_app', c.oid, 'DELETE')
    AND ${noTableOrColumnAccess(sql`'eyadex_platform'`)}
    AND ${noTableOrColumnAccess(sql`'eyadex_auth'`)}
    AND ${noTableOrColumnAccess(sql`'eyadex_dispatcher'`)}
    AND ${noTableOrColumnAccess(sql`0::oid`)}
    AND has_table_privilege(to_regrole('eyadex_pdf_retention')::oid, c.oid, 'SELECT')
    AND has_table_privilege(to_regrole('eyadex_pdf_retention')::oid, c.oid, 'DELETE')
    AND NOT has_any_column_privilege(to_regrole('eyadex_pdf_retention')::oid, c.oid, 'INSERT,UPDATE')
  ) = ${LEDGER_TABLES.length} AS ok
  FROM pg_class c
  WHERE c.relnamespace = to_regnamespace('public') AND c.relname IN (${ledgerNames})`);

/** نفس قائمة `GRANT UPDATE (...)` لكل جدول في 0077، بترتيب الأعمدة. */
const APP_UPDATE: Readonly<Record<string, string>> = {
  invoice_pdf_jobs:
    "status,attempt,retry_count,fence,lease_token,lease_until,deadline_at,next_attempt_at,clinic_slot,ready_until,cleanup_due_at,error_code,updated_at",
  invoice_pdf_upload_attempts:
    "state,writer_stopped_at,cleanup_due_at,deleted_at,terminal_at,updated_at",
  invoice_pdf_artifacts: "state,deleted_at",
};
const expectedUpdates = sql.join(
  Object.entries(APP_UPDATE).map(
    ([relname, columns]) => sql`(relname = ${relname} AND app_update = ${columns})`,
  ),
  sql` OR `,
);

/**
 * `eyadex_app` بيعدّل الأعمدة المتغيّرة بس في كل جدول دليل، وبنفس القائمة وترتيبها في 0077؛
 * أي عمود تاني — هوية المهمة ولا مفاتيحها — مش قابل للتعديل.
 */
const requireUpdateColumns = baselineCheck(sql`
  SELECT count(*) FILTER (WHERE ${expectedUpdates}) = ${LEDGER_TABLES.length} AS ok
  FROM (SELECT c.relname::text AS relname,
               string_agg(a.attname::text, ',' ORDER BY a.attnum)
                 FILTER (WHERE has_column_privilege('eyadex_app', c.oid, a.attnum, 'UPDATE'))
                 AS app_update
        FROM pg_class c
        JOIN pg_attribute a ON a.attrelid = c.oid
        WHERE c.relnamespace = to_regnamespace('public') AND c.relname IN (${ledgerNames})
          AND a.attnum > 0 AND NOT a.attisdropped
        GROUP BY c.oid, c.relname) app_columns`);

/**
 * تعبير عزل العيادة زي ما PostgreSQL بيرجعه من `pg_get_expr` لسياسات خط الأساس (0077 و0078)،
 * حرف بحرف: قيمة نصية واحدة بتتبعت باراميتر مربوط (`$n`) في كل مكان بتتقارن فيه.
 */
const TENANT_POLICY_EXPR =
  "(clinic_id = (NULLIF(current_setting('app.clinic_id'::text, true), ''::text))::uuid)";

/**
 * ست سياسات بس على جداول الدليل، اتنين في كل واحد (0077 و0078): `tenant` لـ `eyadex_app` بشرط
 * القراءة والكتابة، و`retention` لـ `eyadex_pdf_retention` بشرط القراءة بس. كل شرط لازم يكون
 * تعبير عزل العيادة نفسه: سياسة زايدة أو ناقصة أو بدور تاني أو بشرط مخفَّف بتوقّف الإقلاع.
 */
const requirePolicies = baselineCheck(sql`
  SELECT count(*) = ${LEDGER_TABLES.length * 2} AND count(*) FILTER (WHERE
    p.polcmd = '*' AND p.polpermissive
    AND pg_catalog.pg_get_expr(p.polqual, p.polrelid) = ${TENANT_POLICY_EXPR}
    AND ((p.polname = 'tenant'
          AND pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) = ${TENANT_POLICY_EXPR}
          AND p.polroles = ARRAY[to_regrole('eyadex_app')]::oid[])
      OR (p.polname = 'retention' AND p.polwithcheck IS NULL
          AND p.polroles = ARRAY[to_regrole('eyadex_pdf_retention')]::oid[]))
  ) = ${LEDGER_TABLES.length * 2} AS ok
  FROM pg_policy p
  JOIN pg_class c ON c.oid = p.polrelid
  WHERE c.relnamespace = to_regnamespace('public') AND c.relname IN (${ledgerNames})`);

/**
 * عمود `pdf_display_revision` في الجداول المصدر التلاتة (0077): `bigint` و`NOT NULL`، مقروء
 * للعامل ومن غير `UPDATE`.
 */
const requireRevisionColumns = baselineCheck(sql`
  SELECT count(*) FILTER (WHERE
    a.atttypid = 'bigint'::regtype AND a.attnotnull
    AND has_column_privilege('eyadex_app', c.oid, a.attnum, 'SELECT')
    AND NOT has_column_privilege('eyadex_app', c.oid, a.attnum, 'UPDATE')
  ) = 3 AS ok
  FROM pg_class c
  JOIN pg_attribute a ON a.attrelid = c.oid
  WHERE c.relnamespace = to_regnamespace('public')
    AND c.relname IN ('clinics', 'branches', 'patients')
    AND a.attname = 'pdf_display_revision' AND a.attnum > 0 AND NOT a.attisdropped`);

/**
 * لكل جدول: زناده اللي بيتحقق منه، كل واحد باسمه ودالته و`tgtype` وأعمدة `UPDATE OF` بتاعته
 * (فاضية لو الزناد مش مربوط بأعمدة). الـ 15 كلهم من 0077 و0078.
 */
const TRIGGERS: Readonly<Record<string, readonly (readonly [string, string, number, string?])[]>> =
  {
    clinics: [["clinics_pdf_display_revision", "pdf_display_revision_change", 23]],
    branches: [["branches_pdf_display_revision", "pdf_display_revision_change", 23]],
    patients: [["patients_pdf_display_revision", "pdf_display_revision_change", 23]],
    invoice_pdf_jobs: [
      ["invoice_pdf_capacity_change", "invoice_pdf_capacity_change", 29],
      ["invoice_pdf_job_guard", "invoice_pdf_job_guard", 23],
      ["invoice_pdf_job_clock", "invoice_pdf_job_clock", 23],
    ],
    invoice_pdf_upload_attempts: [
      ["invoice_pdf_upload_guard", "invoice_pdf_upload_guard", 7],
      ["invoice_pdf_upload_deleted", "invoice_pdf_deleted_guard", 19],
      ["invoice_pdf_upload_clock", "invoice_pdf_evidence_clock", 23],
      ["invoice_pdf_upload_cleanup_guard", "invoice_pdf_upload_cleanup_guard", 19, "state"],
      ["invoice_pdf_upload_lifecycle", "invoice_pdf_lifecycle_guard", 19, "state"],
    ],
    invoice_pdf_artifacts: [
      ["invoice_pdf_artifact_deleted", "invoice_pdf_deleted_guard", 19],
      ["invoice_pdf_artifact_clock", "invoice_pdf_evidence_clock", 23],
      ["invoice_pdf_artifact_upload_guard", "invoice_pdf_artifact_upload_guard", 23, "state"],
      ["invoice_pdf_artifact_lifecycle", "invoice_pdf_lifecycle_guard", 23, "state"],
    ],
  };
const TRIGGER_ROWS: readonly (readonly [string, string, string, number, string])[] = Object.entries(
  TRIGGERS,
).flatMap(([relname, triggers]) =>
  triggers.map(([tgname, proname, tgtype, columns]) => [
    relname,
    tgname,
    proname,
    tgtype,
    columns ?? "",
  ]),
);
const expectedTriggers = sql.join(
  TRIGGER_ROWS.map(
    ([relname, tgname, proname, tgtype, columns]) =>
      sql`(${relname}::text, ${tgname}::text, ${proname}::text, ${tgtype}::int2, ${columns}::text)`,
  ),
  sql`, `,
);

/**
 * كل زناد متوقَّع لازم يكون موجود ومفعّل (`O` أو `A`) ومرتبط بدالته بالظبط: الاسم والـ schema
 * و`tgtype` والأعمدة.
 */
const requireTriggers = baselineCheck(sql`
  SELECT count(*) FILTER (WHERE
    t.tgenabled IN ('O', 'A') AND p.pronamespace = to_regnamespace('public')
    AND p.proargtypes = ''::oidvector AND p.proname::text = expected.proname
    AND t.tgtype = expected.tgtype AND COALESCE(bound.columns, '') = expected.columns
  ) = ${TRIGGER_ROWS.length} AS ok
  FROM (VALUES ${expectedTriggers}) AS expected(relname, tgname, proname, tgtype, columns)
  LEFT JOIN pg_class c ON c.relname = expected.relname AND c.relnamespace = to_regnamespace('public')
  LEFT JOIN pg_trigger t ON t.tgrelid = c.oid AND t.tgname = expected.tgname AND NOT t.tgisinternal
  LEFT JOIN pg_proc p ON p.oid = t.tgfoid
  LEFT JOIN LATERAL (SELECT string_agg(a.attname::text, ',' ORDER BY u.ord) AS columns
                     FROM unnest(t.tgattr) WITH ORDINALITY AS u(attnum, ord)
                     JOIN pg_attribute a ON a.attrelid = t.tgrelid AND a.attnum = u.attnum) bound
    ON true`);

/** الدالتين الخاصتين (0077 و0078): مفتاح القراءة، التوقيع الكامل، نوع الرجوع، والدور المالك. */
const PRIVATE_FUNCTIONS = sql`(VALUES
  ('purge', 'public.purge_invoice_pdf_evidence()', 'void', 'eyadex_pdf_retention'),
  ('capacity', 'public.invoice_pdf_capacity_change()', 'trigger', 'eyadex_pdf_capacity'))`;

/**
 * الدالتين الخاصتين `SECURITY DEFINER` مع `search_path=pg_catalog`، بيرجعوا النوع المتوقَّع،
 * ومالكهم دور خاص: من غير دخول ولا أي سلطة ولا عضوية في أي اتجاه.
 */
const requirePrivateFunctions = baselineCheck(sql`
  SELECT count(*) FILTER (WHERE
    p.prosecdef AND 'search_path=pg_catalog' = ANY(p.proconfig)
    AND p.prorettype = expected.return_type::regtype AND p.proowner = to_regrole(expected.owner)
    AND NOT r.rolcanlogin AND NOT r.rolsuper AND NOT r.rolbypassrls
    AND NOT r.rolcreatedb AND NOT r.rolcreaterole AND NOT r.rolreplication
    AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = r.oid OR m.member = r.oid)
  ) = 2 AS ok
  FROM ${PRIVATE_FUNCTIONS} AS expected(kind, signature, return_type, owner)
  LEFT JOIN pg_proc p ON p.oid = to_regprocedure(expected.signature)
  LEFT JOIN pg_roles r ON r.oid = p.proowner`);

/**
 * `EXECUTE` من أدوار التشغيل و`PUBLIC`: للمسح `eyadex_dispatcher` بس، ولتعديل السعة ولا حد.
 * الصلاحية بتتقرا من الـ ACL نفسه بعد `aclexplode`، والقائمة الافتراضية (اللي فيها `PUBLIC`)
 * بتتطبّق على دالة من غير `proacl`.
 */
const requireFunctionGrants = baselineCheck(sql`
  SELECT count(*) FILTER (WHERE kind = 'purge' AND grantee = 'eyadex_dispatcher') = 1
    AND bool_and(
      grantee NOT IN ('eyadex_app', 'eyadex_platform', 'eyadex_auth', 'eyadex_dispatcher', 'PUBLIC')
      OR (kind = 'purge' AND grantee = 'eyadex_dispatcher')) AS ok
  FROM (SELECT expected.kind,
               CASE WHEN entry.grantee = 0 THEN 'PUBLIC'
                    ELSE entry.grantee::regrole::text END AS grantee
        FROM ${PRIVATE_FUNCTIONS} AS expected(kind, signature, return_type, owner)
        CROSS JOIN LATERAL (SELECT p.proacl, p.proowner FROM pg_proc p
                            WHERE p.oid = to_regprocedure(expected.signature)) proc
        CROSS JOIN LATERAL aclexplode(COALESCE(proc.proacl, acldefault('f', proc.proowner))) entry
        WHERE entry.privilege_type = 'EXECUTE') grants`);

/**
 * جدول السعة (0077) موجود، ولا دور تشغيل ولا `PUBLIC` عنده عليه `DELETE` على مستوى الجدول، ولا
 * `SELECT` ولا `INSERT` ولا `UPDATE` لا على الجدول ولا على أي عمود (`noTableOrColumnAccess`).
 */
const requireCapacityTable = baselineCheck(sql`
  SELECT c.relkind = 'r'
    AND ${noTableOrColumnAccess(sql`'eyadex_app'`)}
    AND ${noTableOrColumnAccess(sql`'eyadex_platform'`)}
    AND ${noTableOrColumnAccess(sql`'eyadex_auth'`)}
    AND ${noTableOrColumnAccess(sql`'eyadex_dispatcher'`)}
    AND ${noTableOrColumnAccess(sql`0::oid`)} AS ok
  FROM pg_class c WHERE c.oid = to_regclass('public.invoice_pdf_capacity')`);

/**
 * قراءات القاموس (`pg_catalog`) اللي بتثبت إن القاعدة على خط الأساس اللي الكود اتكتب له (0077
 * و0078) قبل ما أي عملية PDF تبدأ (ADR-0043 §3). كلها `SELECT` للقراءة فقط، من غير تعديل ولا
 * `set_config`. الكائنات بتتحل بـ OIDs، فالقاعدة الناقصة (0076 أو 0077) بترجع صف ناقص أو `null`
 * بدل ما ترمي. `PUBLIC` بيتفحص بصفر، ولا باسمه.
 * @param tx معاملة على دور `eyadex_app` من غير عيادة
 * @returns وعد بيقف لما القراءات التمانية تخلص بالترتيب
 * @throws PdfBaselineError لو أي قراءة فشلت أو رجعت حقيقة مش زي خط الأساس
 */
export async function verifyPdfBaseline(tx: Tx): Promise<void> {
  await requireLedgerTables(tx);
  await requireUpdateColumns(tx);
  await requirePolicies(tx);
  await requireRevisionColumns(tx);
  await requireTriggers(tx);
  await requirePrivateFunctions(tx);
  await requireFunctionGrants(tx);
  await requireCapacityTable(tx);
}
