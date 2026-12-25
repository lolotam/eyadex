import type { FastifyReply, FastifyRequest } from "fastify";

import { ApiError } from "../../../shared/errors.ts";

// Fastify hands a GET no parsed body, so a body is recognised by what declares it, and is never read.
const declaresBody = (request: FastifyRequest): boolean => {
  const length = request.headers["content-length"];
  return (
    request.headers["transfer-encoding"] !== undefined ||
    (typeof length === "string" && Number(length) > 0)
  );
};

/**
 * `GET /v1/invoices/:id/pdf` (enabled) accepts nothing but its path: no query key and no body. The
 * refusal names neither the key nor the value, which can carry data a client put in the wrong place,
 * and it comes before the limiter so a malformed request is never counted (ADR-0044 §1).
 *
 * @param request الطلب
 */
export const refuseDownloadInputs = (request: FastifyRequest): void => {
  const queryAt = request.url.indexOf("?");
  if (queryAt !== -1 && request.url.slice(queryAt + 1) !== "") throw new ApiError("validation");
  if (declaresBody(request)) throw new ApiError("validation");
};

/**
 * رؤوس §7 لملف PDF متسلم: النوع، واسم الملف المبني من رقم الفاتورة المقفول، ومنع التخزين ومنع
 * التخمين. مافيش هنا اسم بيوقّع الفاتورة ولا معرّف ولا رابط.
 *
 * @param reply الرد
 * @param disposition قيمة `Content-Disposition` المبني والمدقوق
 * @returns نفس الرد
 */
export const sendPdfHeaders = (reply: FastifyReply, disposition: string): FastifyReply =>
  reply
    .header("content-type", "application/pdf")
    .header("content-disposition", disposition)
    .header("cache-control", "no-store")
    .header("x-content-type-options", "nosniff");

/**
 * بيراقب انقطاع الاتصال على مسار التحميل: `close` على الرد الخام بيعمل `abort` لإشارة الطلب. لازم
 * يتسجل قبل أول `await` في المسار، و`reply.raw.destroyed` بيتفحص كمان لو الاتصال راح قبل كده.
 *
 * @param reply الرد
 * @param abort اللي بيحصل لما الاتصال ينقطع
 * @returns دالة بتشيل المستمع
 */
export const watchDisconnect = (reply: FastifyReply, abort: () => void): (() => void) => {
  const raw = reply.raw;
  raw.once("close", abort);
  if (raw.destroyed) abort();
  return () => {
    raw.off("close", abort);
  };
};

/**
 * بيمسك مقعد القراءة لحد ما الرد يخلص: `finish` لو اتسلم، أو `close` لو فشل الإرسال أو الاتصال
 * قطع، وأول واحد فيهم بيشيل التاني. `release()` بيتنادي مرة واحدة، وعمره ما قبل ما الرد يخلص.
 *
 * @param reply الرد
 * @param release اللي بيفك المقعد
 */
export const holdReadUntilSent = (reply: FastifyReply, release: () => void): void => {
  const raw = reply.raw;
  const done = () => {
    raw.off("finish", done);
    raw.off("close", done);
    release();
  };
  if (raw.destroyed) {
    done();
    return;
  }
  raw.once("finish", done);
  raw.once("close", done);
};
