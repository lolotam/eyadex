import {
  createDatabase as openDatabase,
  type Database,
  type DatabaseOptions,
  type DispatcherOutbox,
  type IdGenerator,
} from "@eyadex/db";
import type { TypstPdfRuntimePaths } from "@eyadex/invoice-pdf/runtime";

import { S3PdfBlobs, type PdfS3Options } from "../shared/blob/s3-pdf-blobs.ts";
import { S3PdfLogos, type PdfLogoS3Options } from "../shared/blob/s3-pdf-logos.ts";
import { createPdfJobExecution } from "./execute-pdf-job.ts";
import {
  assertSamePdfDatabase,
  verifyPdfDatabase,
  type PdfDatabaseUrls,
} from "./persistence/pg-pdf-prerequisites.ts";
import { PgPdfArtifactLedger } from "./persistence/pg-pdf-artifact-ledger.ts";
import { PgPdfClinicEligibility } from "./persistence/pg-pdf-clinic-eligibility.ts";
import { PgPdfClinicFinder } from "./persistence/pg-pdf-clinic-finder.ts";
import { PgPdfCleanupStore } from "./persistence/pg-pdf-cleanup.ts";
import { PgPdfExpiryStore } from "./persistence/pg-pdf-expiry.ts";
import { PgPdfJobStore } from "./persistence/pg-pdf-job-store.ts";
import { PgPdfProbeStore } from "./persistence/pg-pdf-probe.ts";
import { PgPdfRenderInputs } from "./persistence/pg-pdf-render-inputs.ts";
import { PgPdfScanStore } from "./persistence/pg-pdf-scan.ts";
import type { PdfArtifactLedger } from "./ports/pdf-artifact-ledger.ts";
import type { PdfClinicEligibility } from "./ports/pdf-clinic-eligibility.ts";
import type { PdfClinicFinder } from "./ports/pdf-clinic-finder.ts";
import type { PdfCleanupStore } from "./ports/pdf-cleanup-store.ts";
import type { PdfEvidenceProbeStore } from "./ports/pdf-evidence-probes.ts";
import type { PdfExpiryStore } from "./ports/pdf-expiry-store.ts";
import type { PdfJobStore } from "./ports/pdf-job-store.ts";
import type { PdfModelRenderer } from "./ports/pdf-model-renderer.ts";
import type { PdfRenderInputs } from "./ports/pdf-render-inputs.ts";
import type { PdfScanStore } from "./ports/pdf-scan-store.ts";
import type { PdfRuntimeConfig } from "./pdf-runtime-config.ts";
import {
  PDF_RENDER_EXECUTION_MS,
  probePdfTemporarySpace,
  verifyPdfDumpPolicy,
  verifyPdfRuntimePaths,
  WORKER_PDF_PATHS,
} from "./rendering/pdf-runtime-prerequisites.ts";
import { TypstPdfModelRenderer } from "./rendering/typst-pdf-model-renderer.ts";
import { createPdfEvidenceScan, type PdfEvidenceScan } from "./scan-pdf-evidence.ts";
import { createPdfEvidenceSweep, type PdfEvidenceSweep } from "./sweep-pdf-evidence.ts";

/**
 * خيارات الـ pool المخصوص لـ PDF (ADR-0043 §2): أربعة connections للتنفيذ والنبض والصيانة
 * والـ readiness، وسقفين قصيرين مناسبين للتأجير، من غير ما يلمس pool العامل المشترك.
 */
export const PDF_DEDICATED_POOL_OPTIONS = {
  role: "eyadex_app",
  maxConnections: 4,
  transactionTimeoutMs: 4_000,
  connectTimeoutSeconds: 2,
} as const satisfies Omit<DatabaseOptions, "url" | "ids">;

/** اعتمادات فتح الموارد: الإعدادات، والروابط، والمقابض المستعارة، والنقاط القابلة للحقن. */
export interface PdfRuntimeResourceDeps {
  readonly config: PdfRuntimeConfig;
  /** روابط الأدوار التلاتة؛ لازم يشاوروا على نفس القاعدة. */
  readonly databaseUrls: PdfDatabaseUrls;
  /** pool المنصة المستعار: دليل العيادات بيقرا منه، ومش بيتقفل من هنا. */
  readonly platform: Pick<Database, "withNoTenant">;
  /** outbox الـ dispatcher المستعار: `ping` بس وقت الإقلاع، ومش بيتقفل من هنا. */
  readonly outbox: Pick<DispatcherOutbox, "ping">;
  readonly ids: IdGenerator;
  /** ساعة رتيبة بالميلي ثانية لتنفيذ المحاولة. */
  readonly monotonicNow: () => number;
  readonly createDatabase?: (options: DatabaseOptions) => Database;
  readonly verifyDatabase?: typeof verifyPdfDatabase;
  readonly verifyDumpPolicy?: () => void;
  readonly verifyPaths?: (paths: TypstPdfRuntimePaths) => Promise<void>;
  readonly probeTemporarySpace?: () => Promise<void>;
  readonly createRenderer?: (paths: TypstPdfRuntimePaths, executionMs: number) => PdfModelRenderer;
  readonly createBlobs?: (options: PdfS3Options) => S3PdfBlobs;
  readonly createLogos?: (options: PdfLogoS3Options) => S3PdfLogos;
}

/** موارد تشغيل PDF المفتوحة وجاهزة؛ كلها مبنية على الـ pool المخصوص والمقابض المملوكة. */
export interface PdfRuntimeResources {
  readonly db: Database;
  /** نسخة الـ renderer الواحدة المشتركة على كل العيادات. */
  readonly renderer: PdfModelRenderer;
  readonly blobs: S3PdfBlobs;
  readonly logos: S3PdfLogos;
  readonly finder: PdfClinicFinder;
  readonly store: PdfJobStore;
  readonly ledger: PdfArtifactLedger;
  readonly eligibility: PdfClinicEligibility;
  readonly inputs: PdfRenderInputs;
  readonly expiry: PdfExpiryStore;
  readonly cleanup: PdfCleanupStore;
  readonly scans: PdfScanStore;
  readonly probes: PdfEvidenceProbeStore;
  /** منفّذ المحاولة الواحدة من `createPdfJobExecution`. */
  readonly execute: ReturnType<typeof createPdfJobExecution>;
  /** المسح (`createPdfEvidenceSweep`) لعيادة واحدة لكل زيارة. */
  readonly sweep: PdfEvidenceSweep;
  /** الفحص المستقل (`createPdfEvidenceScan`) لعيادة واحدة لكل زيارة. */
  readonly scan: PdfEvidenceScan;
  /** نفس `db.ping()`: فحص الجلسة على دور الـ pool المخصوص. */
  ping(): Promise<void>;
  /**
   * بيقفل المقابض المملوكة مرة واحدة بس (نفس الوعد في كل مرة)، من غير ما يقفل المنصة ولا
   * الـ outbox. وقت الإقلاع فشل التحرير ما بيكتمش الخطأ الأساسي؛ هنا بيبان.
   *
   * @throws Error برمز `pdf_resource_release_failed` لو أي مقبض فشل في القفل
   */
  close(): Promise<void>;
}

/** المقابض اللي المصنع بيملكها ويقفلها بعد ما اتفتحت كلها؛ المقابض المستعارة مش منها. */
interface OpenedHandles {
  db: Database;
  blobs: S3PdfBlobs;
  logos: S3PdfLogos;
}

/** نفس المقابض وقت الإقلاع: كل واحد بيتسجّل من لحظة ما بيفتح، وقبله مش موجود. */
type OwnedHandles = Partial<OpenedHandles>;

/** بينفّذ قفل ممكن يرمي بشكل متزامن جوه promise، فالخطأ يطلع كـ rejection مش exception. */
const settle = (close: () => unknown): Promise<unknown> => Promise.resolve().then(close);

/**
 * بيقفل كل مقبض مملوك اتفتح فعلاً، مرة واحدة، ومستني كل واحد يخلص قبل ما يحكم: رمي متزامن أو
 * رفض متأخر الاتنين بيتحسبوا فشل تحرير. لو أي مقبض فشل بيرمي `pdf_resource_release_failed`
 * ثابتة، من غير سبب خام ولا `AggregateError`، عشان المشرف يعرف إن التصريف ما اكتملش.
 *
 * @param owned المقابض المملوكة اللي اتفتحت
 * @throws Error برمز `pdf_resource_release_failed` لو أي مقبض فشل في القفل
 */
async function releaseOwned(owned: OwnedHandles): Promise<void> {
  const { blobs, logos, db } = owned;
  const outcomes = await Promise.allSettled([
    blobs === undefined ? undefined : settle(() => blobs.close()),
    logos === undefined ? undefined : settle(() => logos.close()),
    db === undefined ? undefined : settle(() => db.close()),
  ]);
  if (outcomes.some((outcome) => outcome.status === "rejected")) {
    throw new Error("pdf_resource_release_failed");
  }
}

const createRenderer = (paths: TypstPdfRuntimePaths, executionMs: number): PdfModelRenderer =>
  new TypstPdfModelRenderer(paths, executionMs);
const createBlobs = (options: PdfS3Options): S3PdfBlobs => new S3PdfBlobs(options);
const createLogos = (options: PdfLogoS3Options): S3PdfLogos => new S3PdfLogos(options);

/**
 * بيفتح موارد تشغيل PDF الفواتير بالترتيب، وبيملك كل مقبض من لحظة ما بيفتح (ADR-0043 §4):
 * تطبيع روابط القاعدة، ثم الـ pool المخصوص، ثم فحص خط الأساس وسياسة الـ core dump ومسارات
 * العامل والمساحة المؤقتة، ثم المصيّر وعميلين منفصلين للمخزنين وتأكيد إن مخزن الـ PDF مش
 * بيتعمله نسخ (versioning). مفيش جلب للشعارات ولا رفع وقت الإقلاع.
 *
 * الإشارة بتتفحص قبل وبعد كل `await`. لو الإقلاع وقف بإشارة أو بخطأ، كل مقبض مملوك اتفتح
 * بيتحرر مرة واحدة والـ pool بيتقفل، من غير ما المقابض المستعارة تتلمس، ومن غير ما خطأ
 * التنظيف يكتم الخطأ الأساسي.
 *
 * @param deps الاعتمادات والنقاط القابلة للحقن
 * @param signal إشارة توقف الإقلاع
 * @returns الموارد المركّبة
 * @throws ConfigurationError لو روابط القاعدة مختلفة، وسبب الإشارة لو الإقلاع اتوقف، وخطأ
 *   أي فحص متطلّب أو مخزن
 */
export async function openPdfRuntimeResources(
  deps: PdfRuntimeResourceDeps,
  signal: AbortSignal,
): Promise<PdfRuntimeResources> {
  signal.throwIfAborted();
  assertSamePdfDatabase(deps.databaseUrls);
  signal.throwIfAborted();
  const owned: OwnedHandles = {};
  try {
    const db = (owned.db = (deps.createDatabase ?? openDatabase)({
      url: deps.databaseUrls.app,
      ...PDF_DEDICATED_POOL_OPTIONS,
      ids: deps.ids,
    }));
    await (deps.verifyDatabase ?? verifyPdfDatabase)(
      db,
      deps.platform,
      deps.outbox,
      deps.databaseUrls,
    );
    signal.throwIfAborted();
    (deps.verifyDumpPolicy ?? verifyPdfDumpPolicy)();
    await (deps.verifyPaths ?? verifyPdfRuntimePaths)(WORKER_PDF_PATHS);
    signal.throwIfAborted();
    await (deps.probeTemporarySpace ?? probePdfTemporarySpace)();
    signal.throwIfAborted();
    const renderer = (deps.createRenderer ?? createRenderer)(
      WORKER_PDF_PATHS,
      PDF_RENDER_EXECUTION_MS,
    );
    const blobs = (owned.blobs = (deps.createBlobs ?? createBlobs)(deps.config.blobs));
    const logos = (owned.logos = (deps.createLogos ?? createLogos)(deps.config.logos));
    await blobs.verifyBucket(signal);
    signal.throwIfAborted();
    return composeResources(deps, { db, blobs, logos }, renderer, () => releaseOwned(owned));
  } catch (error) {
    // Rollback only: a handle that failed to close must never replace the error that stopped the start.
    await releaseOwned(owned).catch(() => undefined);
    throw error;
  }
}

/** بيربط المخازن الثمانية والمنفّذين على الـ pool المخصوص، وبيسمّي القفل مرة واحدة. */
function composeResources(
  deps: PdfRuntimeResourceDeps,
  handles: OpenedHandles,
  renderer: PdfModelRenderer,
  release: () => Promise<void>,
): PdfRuntimeResources {
  const { db, blobs, logos } = handles;
  const store = new PgPdfJobStore(db, deps.ids, deps.config.rendererRevision);
  const ledger = new PgPdfArtifactLedger(db, deps.ids);
  const eligibility = new PgPdfClinicEligibility(db);
  const inputs = new PgPdfRenderInputs(db);
  const expiry = new PgPdfExpiryStore(db);
  const cleanup = new PgPdfCleanupStore(db);
  const scans = new PgPdfScanStore(db);
  const execute = createPdfJobExecution({
    store,
    ledger,
    eligibility,
    inputs,
    rendererRevision: deps.config.rendererRevision,
    logos,
    blobs,
    cipher: deps.config.cipher,
    now: deps.monotonicNow,
  });
  let closing: Promise<void> | undefined;
  return {
    db,
    renderer,
    blobs,
    logos,
    finder: new PgPdfClinicFinder(deps.platform),
    store,
    ledger,
    eligibility,
    inputs,
    expiry,
    cleanup,
    scans,
    probes: new PgPdfProbeStore(db),
    execute,
    sweep: createPdfEvidenceSweep({ expiry, cleanup, blobs }),
    scan: createPdfEvidenceScan({ cleanup, scans, blobs }),
    ping: () => db.ping(),
    close: () => (closing ??= release()),
  };
}
