import type { Tx } from "@eyadex/db";
import {
  PdfBaselineError,
  verifyPdfBaseline as verifyCatalogue,
} from "@eyadex/db/pdf-prerequisites-catalog";

import { PdfPrerequisiteError } from "../rendering/pdf-runtime-prerequisites.ts";

/**
 * فحص خط الأساس بتاع العامل. القاموس نفسه عايش في `@eyadex/db` والـ API بيقراه من هناك، عشان
 * ما يبقاش قاموسين يزحفوا عن بعض. هنا بيتلبّس خطأ العامل الثابت: `PdfBaselineError` بيرجع
 * مرحلة `database`، والرسالة ثابتة ومن غير `cause`، فلا SQL ولا اسم علاقة بيوصل لأي سجل
 * (ADR-0043 §3). أي خطأ تاني مش من القاموس بيمرّ زي ما هو لـ `verifyPdfDatabase`، اللي بتسمّيه
 * مرحلة `database` برضه، زي ما كان قبل نقل القاموس.
 *
 * @param tx معاملة على دور `eyadex_app` من غير عيادة
 * @returns وعد بيقف لما القراءات التمانية تخلص
 * @throws PdfPrerequisiteError بمرحلة `database` لو أي حقيقة مش زي خط الأساس أو القراءة فشلت
 */
export async function verifyPdfBaseline(tx: Tx): Promise<void> {
  try {
    await verifyCatalogue(tx);
  } catch (error) {
    if (error instanceof PdfBaselineError) throw new PdfPrerequisiteError("database");
    throw error;
  }
}
