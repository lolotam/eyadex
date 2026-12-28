import { constants } from "node:fs";
import { access, lstat, mkdtemp, open, realpath, rmdir, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix } from "node:path";

import { assertPdfDumpPolicy, type TypstPdfRuntimePaths } from "@eyadex/invoice-pdf/runtime";

/** مرحلة من مراحل متطلّبات التشغيل اللي بتتفحص قبل ما العامل يمسك أول مهمة PDF. */
export type PdfPrerequisiteStage =
  "database" | "dump_policy" | "paths" | "temporary_space" | "renderer";

/**
 * متطلّب تشغيل وقف الإقلاع. الرسالة ثابتة ومنها المرحلة بس: مسار ولا SQL ولا `errno` ولا قيمة
 * بيوصلوا لأي سجل، ومن غير `cause` (ADR-0043).
 */
export class PdfPrerequisiteError extends Error {
  override readonly name = "PdfPrerequisiteError";
  /** المرحلة اللي وقفت. */
  readonly stage: PdfPrerequisiteStage;

  /**
   * @param stage المرحلة اللي فشلت
   */
  constructor(stage: PdfPrerequisiteStage) {
    super("pdf_prerequisite_failed");
    this.stage = stage;
  }
}

/** مسارات العامل الموثوقة داخل صورة الـ container؛ مش متغيّرات بيئة (ADR-0043 §4). */
export const WORKER_PDF_PATHS = {
  script: "/app/assets/invoice-pdf/render.mjs",
  fonts: "/app/assets/fonts",
  typst: "/usr/local/bin/typst",
  qpdf: "/usr/local/bin/qpdf-memory",
  root: "/pdf-root",
} as const satisfies TypstPdfRuntimePaths;

/** حدّ التنفيذ الواحد بالميلي ثانية؛ المصيّر بيقسّمه على تحضير الشعار والرسم مع بعض. */
export const PDF_RENDER_EXECUTION_MS = 30_000;

// المسارات اللي بتبدأ بـ `/` بتفضل بصيغة POSIX على أي نظام: مسارات الـ container كده في الإنتاج،
// وفحوصات الوحدة بتشتغل بالشكل نفسه على Windows وLinux.
const joinUnder = (base: string, name: string): string =>
  base.startsWith("/") ? posix.join(base, name) : join(base, name);
const parentOf = (target: string): string =>
  target.startsWith("/") ? posix.dirname(target) : dirname(target);
const isTrusted = (target: string): boolean =>
  (target.startsWith("/") || isAbsolute(target)) && !target.includes("\0");

/**
 * بيتأكد إن سياسة الـ core dump في Linux بتمنع تفريغ ذاكرة العامل (النموذج بيحمل بيانات
 * مراجع)، من خلال `assertPdfDumpPolicy`. أي فشل — سياسة مكشوفة أو `/proc` مش مقروء — متطلّب
 * ناقص بيوقف الإقلاع.
 *
 * @param check فحص السياسة؛ الافتراضي `assertPdfDumpPolicy` من `@eyadex/invoice-pdf/runtime`
 * @throws PdfPrerequisiteError بمرحلة `dump_policy` لو الفحص رمى
 */
export function verifyPdfDumpPolicy(check: () => void = assertPdfDumpPolicy): void {
  try {
    check();
  } catch {
    throw new PdfPrerequisiteError("dump_policy");
  }
}

/** عمليات نظام الملفات اللي فحص المسارات بيستخدمها؛ الافتراضي `node:fs/promises`. */
export interface PdfPathCheckOps {
  readonly platform?: NodeJS.Platform;
  readonly realpath?: (target: string) => Promise<string>;
  readonly lstat?: (target: string) => Promise<StatKind>;
  readonly access?: (target: string, mode?: number) => Promise<void>;
}

interface StatKind {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

// الوحدات اللي `render.mjs` بيستوردها جنب ملفه، وملفّي الخط العربي اللي القالب بيرسم بيهم.
const SCRIPT_SIBLINGS = ["template.mjs", "bind.mjs", "page-order.mjs"] as const;
const FONT_FILES = ["Amiri-Regular.ttf", "Amiri-Bold.ttf"] as const;

/**
 * بيتأكد إن مسارات العامل مطلقة ومن غير `NUL` وكنونية (نتيجة `realpath` بتساوي المسار نفسه،
 * فالـ symlink والنقاط النسبية مرفوضين)، وإن السكربت والوحدات اللي بيستوردها وملفّي الخط ملفات
 * عادية مقروءة، وإن مجلد الخطوط ومجلد العمل مجلدات، و`typst` و`qpdf` قابلين للتنفيذ. مجلد العمل
 * `/pdf-root` لازم يكون قابل للبحث ومش قابل للكتابة من دور العامل على Linux (ADR-0043).
 *
 * @param paths مسارات العامل
 * @param ops عمليات نظام الملفات؛ للحقن في اختبارات الوحدة
 * @throws PdfPrerequisiteError بمرحلة `paths` لأي مسار مش موثوق أو أي فشل في الفحص
 */
export async function verifyPdfRuntimePaths(
  paths: TypstPdfRuntimePaths,
  ops: PdfPathCheckOps = {},
): Promise<void> {
  const io: Required<PdfPathCheckOps> = {
    platform: process.platform,
    realpath,
    lstat,
    access,
    ...ops,
  };
  try {
    const files = [
      paths.script,
      ...SCRIPT_SIBLINGS.map((name) => joinUnder(parentOf(paths.script), name)),
      ...FONT_FILES.map((name) => joinUnder(paths.fonts, name)),
    ];
    const binaries = [paths.typst, paths.qpdf];
    const directories = [paths.fonts, paths.root];
    const targets = [...files, ...binaries, ...directories];
    if (!targets.every(isTrusted)) throw new Error("untrusted_path");
    for (const target of targets) {
      if ((await io.realpath(target)) !== target) throw new Error("non_canonical_path");
    }
    for (const target of directories) {
      const kind = await io.lstat(target);
      if (!kind.isDirectory() || kind.isSymbolicLink()) throw new Error("not_a_directory");
    }
    for (const target of files) {
      const kind = await io.lstat(target);
      if (!kind.isFile() || kind.isSymbolicLink()) throw new Error("not_a_file");
      await io.access(target, constants.R_OK);
    }
    for (const target of binaries) {
      const kind = await io.lstat(target);
      if (!kind.isFile() || kind.isSymbolicLink()) throw new Error("not_a_file");
      await io.access(target, constants.X_OK);
    }
    await io.access(paths.root, constants.X_OK);
    if (io.platform === "linux" && (await isWritable(io, paths.root))) {
      throw new Error("writable_root");
    }
  } catch {
    throw new PdfPrerequisiteError("paths");
  }
}

/** رفض الصلاحية هنا هو النتيجة المطلوبة، فبيترجع `false` بدل ما يرمي. */
async function isWritable(io: Required<PdfPathCheckOps>, target: string): Promise<boolean> {
  try {
    await io.access(target, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** الجزء اللي الفحص محتاجه من مقبض الملف. */
interface ProbeFile {
  write(data: Uint8Array): Promise<{ bytesWritten: number }>;
  stat(): Promise<{ mode: number; isFile(): boolean }>;
  close(): Promise<void>;
}

/** عمليات المساحة المؤقتة اللي الفحص بيستخدمها؛ الافتراضي `node:os.tmpdir` و`node:fs/promises`. */
export interface PdfTempSpaceOps {
  readonly platform?: NodeJS.Platform;
  readonly tmpdir?: () => string;
  readonly pdfRoot?: string;
  readonly realpath?: (target: string) => Promise<string>;
  readonly mkdtemp?: (prefix: string) => Promise<string>;
  readonly stat?: (target: string) => Promise<{ mode: number; isDirectory(): boolean }>;
  readonly open?: (target: string, flags: string, mode: number) => Promise<ProbeFile>;
  readonly unlink?: (target: string) => Promise<void>;
  readonly rmdir?: (target: string) => Promise<void>;
}

/** أول خطأ بيسبق أي خطأ في التنظيف بعده. */
type Failure = { readonly error: unknown };

/** بينفّذ خطوة وبيرجع خطأها لو رمت، بدل ما يوقّف خطوات التنظيف اللي بعدها. */
async function attempt(step: () => unknown): Promise<Failure | undefined> {
  try {
    await step();
    return undefined;
  } catch (error) {
    return { error };
  }
}

/**
 * بيفحص المساحة المؤقتة اللي الشعار بيتجهّز فيها قبل الرسم (ADR-0043): المجلد لازم يكون مطلق
 * وكنوني ومختلف عن `/pdf-root`. الفحص بيبني مجلد بـ `mkdtemp` (`0700` على Linux)، بيفتح فيه ملف
 * بـ `wx` (`0600` على Linux)، بيكتب فيه بايت واحد، وبيقفله ويمسحه ويمسح المجلد. اللي اتبنى
 * بيتنضّف على أي فشل جزئي؛ وأي فشل — حتى في التنظيف — متطلّب ناقص.
 *
 * @param ops عمليات المساحة المؤقتة؛ للحقن في اختبارات الوحدة
 * @throws PdfPrerequisiteError بمرحلة `temporary_space` لأي فشل في الفحص أو في التنظيف
 */
export async function probePdfTemporarySpace(ops: PdfTempSpaceOps = {}): Promise<void> {
  const io: Required<PdfTempSpaceOps> = {
    platform: process.platform,
    tmpdir,
    pdfRoot: WORKER_PDF_PATHS.root,
    realpath,
    mkdtemp,
    stat,
    open,
    unlink,
    rmdir,
    ...ops,
  };
  try {
    await probeTemporarySpace(io);
  } catch {
    throw new PdfPrerequisiteError("temporary_space");
  }
}

async function probeTemporarySpace(io: Required<PdfTempSpaceOps>): Promise<void> {
  const dir = io.tmpdir();
  if (!isTrusted(dir)) throw new Error("untrusted_tmpdir");
  if ((await io.realpath(dir)) !== dir) throw new Error("non_canonical_tmpdir");
  if ((await io.realpath(io.pdfRoot)) === dir) throw new Error("tmpdir_is_pdf_root");
  const created = await io.mkdtemp(joinUnder(dir, "eyadex-pdf-probe-"));
  let handle: ProbeFile | undefined;
  let file: string | undefined;
  // كل خطوة بتتنفّذ بالترتيب حتى لو اللي قبلها فشلت، وأول خطأ هو اللي بيرجع: فشل التنظيف
  // ما بيكتمش سببه. واللي اتعمل فعلاً بس هو اللي بيتنضّف.
  const failure = [
    await attempt(async () => {
      const kind = await io.stat(created);
      if (!kind.isDirectory() || (io.platform === "linux" && (kind.mode & 0o777) !== 0o700)) {
        throw new Error("insecure_probe_directory");
      }
      const target = joinUnder(created, "probe");
      handle = await io.open(target, "wx", 0o600);
      file = target;
      const written = await handle.write(new Uint8Array(1));
      const info = await handle.stat();
      if (
        written.bytesWritten !== 1 ||
        !info.isFile() ||
        (io.platform === "linux" && (info.mode & 0o777) !== 0o600)
      ) {
        throw new Error("insecure_probe_file");
      }
    }),
    await attempt(() => handle?.close()),
    await attempt(() => (file === undefined ? undefined : io.unlink(file))),
    await attempt(() => io.rmdir(created)),
  ].find((step) => step !== undefined);
  if (failure !== undefined) throw failure.error;
}
