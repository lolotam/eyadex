/**
 * رسائل مسار فواتير PDF الثابتة (ADR-0043 §5): نص الرسالة اسم حدث من قائمة مغلقة، ومفيش بيانات
 * عيادة بيتتركّب منه أبدًا. `shared/` ما بيستوردش من `invoice-pdfs/`، فالقائمة ساكنة هنا.
 */
export const INVOICE_PDF_LOG_EVENTS = [
  "invoice pdf poll failed",
  "invoice pdf job completed",
  "invoice pdf job failed",
  "invoice pdf renderer retired",
  "invoice pdf spool cleanup failed",
  "invoice pdf sweep completed",
  "invoice pdf sweep failed",
  "invoice pdf scan completed",
  "invoice pdf scan failed",
  "invoice pdf probe completed",
  "invoice pdf probe failed",
  "invoice pdf evidence alert",
  "invoice pdf purge completed",
  "invoice pdf purge failed",
] as const;

// Every message the worker logs (CLAUDE.md §8). Anything else is replaced by "log message withheld".
export const WORKER_LOG_EVENTS = [
  "worker started",
  "worker failed to start",
  "worker shutdown started",
  "worker shutdown completed",
  "worker shutdown timed out",
  "worker shutdown failed",
  "outbox event handled",
  "outbox event failed",
  "outbox poll failed",
  "expiry reminder scan completed",
  "expiry reminder scan failed",
  "appointment reminder scan completed",
  "appointment reminder scan failed",
  "retention purge completed",
  "retention purge failed",
  "nest",
  "nest error",
  "nest warning",
  ...INVOICE_PDF_LOG_EVENTS,
] as const;
