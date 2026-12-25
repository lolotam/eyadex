import type { Tx } from "@eyadex/db";

import type {
  InvoicePdfDownloadState,
  PdfBundle,
  PdfCandidate,
  PdfGeneration,
  PdfStateFacts,
} from "../ports/invoice-pdf-state.ts";
import {
  bundleOf,
  factsOf,
  lockPdfBundle,
  pdfBundleStillLive,
  readPdfStateRow,
} from "./pg-invoice-pdf-bundle.ts";

/**
 * The invoice PDF generation state, read by the status route (PR A) and by the private download
 * (ADR-0044 §3, §6). The status hint and the delivery share one statement, so they can never select a
 * job, or judge its evidence, differently; only the download locks, and only in its second pass.
 */
export class PgInvoicePdfState implements InvoicePdfDownloadState {
  /**
   * بيرجع حقول الحالة بس، لمسار الحالة اللي بيرشّد كلمة للعميل.
   *
   * @param tx معاملة العيادة
   * @param generation الجيل المطلوب
   * @returns حقول الحالة
   */
  async read(tx: Tx, generation: PdfGeneration): Promise<PdfStateFacts> {
    return factsOf(await readPdfStateRow(tx, generation));
  }

  /**
   * بيرجع حقول الحالة وحزمة شغل الـ `ready` الحي من نفس الجملة، لمسار التسليم.
   *
   * @param tx معاملة العيادة
   * @param generation الجيل المطلوب
   * @returns حقول الحالة، والحزمة أو `null`
   */
  async readBundle(
    tx: Tx,
    generation: PdfGeneration,
  ): Promise<{ readonly facts: PdfStateFacts; readonly bundle: PdfBundle | null }> {
    const row = await readPdfStateRow(tx, generation);
    return { facts: factsOf(row), bundle: bundleOf(row) };
  }

  /**
   * بيقفل صفوف الحزمة الأصلية بالترتيب، ويقف عند أول صف ناقص.
   *
   * @param tx معاملة العيادة
   * @param candidate المرشّح الأصلي
   * @returns صح لو التلاتة اتقفلوا
   */
  lockBundle(tx: Tx, candidate: PdfCandidate): Promise<boolean> {
    return lockPdfBundle(tx, candidate);
  }

  /**
   * بيتأكد إن الحزمة المقفولة لسه حية وموعدها في المستقبل بساعة قاعدة البيانات.
   *
   * @param tx معاملة العيادة
   * @param candidate المرشّح الأصلي
   * @returns صح لو لسه حية
   */
  stillLive(tx: Tx, candidate: PdfCandidate): Promise<boolean> {
    return pdfBundleStillLive(tx, candidate);
  }
}
