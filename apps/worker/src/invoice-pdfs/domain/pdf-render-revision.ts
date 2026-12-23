/** مراجعات العرض الثلاث التي تحرسها قاعدة البيانات، كنصوصها المخزّنة حتى لا يتحول bigint إلى number. */
export interface PdfRenderRevisions {
  readonly clinic: string;
  readonly branch: string;
  readonly patient: string;
}

// نفس تعبير الـ CHECK على `invoice_pdf_jobs.render_revision` (0077): أي قيمة تانية مرفوضة.
const RENDER_REVISION = /^[A-Za-z0-9_.-]+:([1-9][0-9]*):([1-9][0-9]*):([1-9][0-9]*)$/;
// العمود `varchar(256)`، والـ API بيفرض نفس السقف في `pdfRevision`؛ الطول الزائد مرفوض هنا كمان.
const RENDER_REVISION_MAX_LENGTH = 256;

/**
 * يستخرج مراجعات العرض الثلاث من هوية الرسم التي حملتها المهمة.
 * @param renderRevision هوية الرسم كما خزّنتها قاعدة البيانات
 * @returns المراجعات الثلاث كنصوص عشرية، جاهزة للمقارنة مع `pdf_display_revision::text`
 * @throws TypeError لو القيمة مش بالشكل اللي بيشترطه الـ CHECK أو أطول من العمود
 */
export function pdfRenderRevisions(renderRevision: string): PdfRenderRevisions {
  const match =
    renderRevision.length > RENDER_REVISION_MAX_LENGTH
      ? null
      : RENDER_REVISION.exec(renderRevision);
  if (match === null) throw new TypeError("invalid PDF render revision");
  const [, clinic, branch, patient] = match;
  return { clinic: clinic!, branch: branch!, patient: patient! };
}

/**
 * يستخرج بادئة الـ renderer من هوية الرسم: النص اللي قبل أول نقطتين، كما خزّنته القاعدة.
 *
 * البادئة إعداد نشر مش جزء من مراجعات العرض؛ مقارنتها ببادئة الـ deployment الموثوقة هي اللي
 * تمنع عامل يعرّض أو ينشر مهمة قبّلها deployment تاني. القيمة بتتحقق بنفس الطريق الأول: اللي مش
 * بالشكل اللي بيشترطه الـ CHECK أو أطول من العمود بيرمي، فمفيش بادئة بتتسحب من هوية مش قانونية.
 *
 * @param renderRevision هوية الرسم كما خزّنتها قاعدة البيانات
 * @returns نص البادئة قبل أول `:`
 * @throws TypeError لو القيمة مش بالشكل اللي بيشترطه الـ CHECK أو أطول من العمود
 */
export function pdfRendererPrefix(renderRevision: string): string {
  pdfRenderRevisions(renderRevision);
  return renderRevision.slice(0, renderRevision.indexOf(":"));
}

// بادئة الـ renderer الموثوقة إعداد نشر: حروف وأرقام و`_` و`.` و`-` فقط، ومن غير أي `:`،
// فما تقدرش تتعارض مع هوية رسم كاملة ولا تتسلل منها مقاطع.
const TRUSTED_RENDERER_REVISION = /^[A-Za-z0-9_.-]{1,250}$/;

/**
 * يتحقق من بادئة الـ renderer الموثوقة للعامل ويعيدها كما هي.
 *
 * القيمة دي هي اللي الالتقاط بيصفّي بيها مهامه (P4b-3b): المهمة اللي بادئتها مش دي تتخطّى
 * ومش بتتحسب ولا بتفشل ولا بتتقاعد من هنا. عشان كده الشكل ضيّق: من حرف واحد لـ 250، ومن غير
 * نقطتين ولا مسافات ولا أسطر، عشان ما توصلكش قيمة مش بادئة أصلًا.
 *
 * @param text البادئة كما جاءت من تركيب الـ deployment
 * @returns نفس النص بعد التحقق
 * @throws TypeError لو النص مش بالشكل المسموح
 */
export function pdfTrustedRendererRevision(text: string): string {
  if (typeof text !== "string" || !TRUSTED_RENDERER_REVISION.test(text)) {
    throw new TypeError("invalid PDF renderer revision");
  }
  return text;
}

/**
 * يقارن هوية الرسم بمراجعات العرض المقروءة. بادئة الـ renderer إعداد نشر ولا تُقارن هنا.
 * @param renderRevision هوية الرسم التي حملتها المهمة
 * @param revisions مراجعات العرض المقروءة من قاعدة البيانات
 * @returns true فقط لو المراجعات الثلاث متطابقة؛ القيمة غير القانونية تختلف عن أي مراجعة
 */
export function pdfRenderRevisionMatches(
  renderRevision: string,
  revisions: PdfRenderRevisions,
): boolean {
  // Through the parser, so the length bound and the expression exist in one place and cannot drift.
  let parsed: PdfRenderRevisions;
  try {
    parsed = pdfRenderRevisions(renderRevision);
  } catch {
    return false;
  }
  return (
    parsed.clinic === revisions.clinic &&
    parsed.branch === revisions.branch &&
    parsed.patient === revisions.patient
  );
}
