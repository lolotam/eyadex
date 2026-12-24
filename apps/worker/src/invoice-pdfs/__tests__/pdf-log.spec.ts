import { describe, expect, it } from "vitest";
import { ConfigurationError } from "@eyadex/observability";

import { INVOICE_PDF_LOG_EVENTS, WORKER_LOG_EVENTS } from "../../shared/log-events.ts";
import { PdfCauseError } from "../domain/pdf-artifact.ts";
import { pdfLog, pdfLogFailure, type PdfLogEvent } from "../pdf-log.ts";
import { createLogCapture, type PdfTestLogger } from "./pdf-schedule-fixtures.ts";

const EXPECTED_EVENTS = [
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

describe("INVOICE_PDF_LOG_EVENTS", () => {
  it("exports the exact 14 fixed strings and spreads them into WORKER_LOG_EVENTS", () => {
    expect(INVOICE_PDF_LOG_EVENTS).toEqual(EXPECTED_EVENTS);
    for (const event of EXPECTED_EVENTS) {
      expect(WORKER_LOG_EVENTS).toContain(event);
    }
  });
});

describe("pdfLog and pdfLogFailure", () => {
  it("routes * completed to info, evidence alert to warn, and all others to error under { invoicePdf }", () => {
    const capture = createLogCapture();
    for (const event of EXPECTED_EVENTS) {
      pdfLog(capture.logger, event, { durationMs: 12 });
    }
    const lines = capture.lines();
    expect(lines).toHaveLength(EXPECTED_EVENTS.length);
    for (const line of lines) {
      const msg = line["msg"] as string;
      const level = line["level"] as number;
      if (msg.endsWith(" completed")) expect(level, msg).toBe(30);
      else if (msg === "invoice pdf evidence alert") expect(level, msg).toBe(40);
      else expect(level, msg).toBe(50);

      expect(line["invoicePdf"]).toEqual({ durationMs: 12, capped: false });
    }
  });

  it("clamps non-negative integers at 9_999_999 and preserves incoming capped: true", () => {
    const capture = createLogCapture();
    pdfLog(capture.logger, "invoice pdf sweep completed", { deleted: 9_999_999 });
    pdfLog(capture.logger, "invoice pdf sweep completed", { deleted: 10_000_000 });
    pdfLog(capture.logger, "invoice pdf probe completed", { unproven: 3, capped: true });

    expect(capture.lines().map((l) => l["invoicePdf"])).toEqual([
      { deleted: 9_999_999, capped: false },
      { deleted: 9_999_999, capped: true },
      { unproven: 3, capped: true },
    ]);
  });

  it("strips invalid numbers, invalid enums, null logCode, and injected forbidden keys/data", () => {
    const capture = createLogCapture();
    const dirty = {
      durationMs: 42,
      deleted: -1,
      stillPresent: Number.NaN,
      storeFailed: Number.POSITIVE_INFINITY,
      rechecked: 1.5,
      anomalies: "7",
      outcome: "not_an_outcome",
      category: "not_a_category",
      code: "not_a_code",
      logCode: null,
      clinicId: "00000000-0000-4000-8000-000000000001",
      jobId: "00000000-0000-4000-8000-000000000002",
      storageKey: "clinic/secret/invoice-pdfs/key",
      path: "/app/assets/secret",
      sql: "SELECT * FROM invoices",
      url: "https://s3.example.test/secret",
      secret: "top-secret-value",
      original: new Error("raw-original-secret"),
      message: "raw-message-secret",
      buffer: Buffer.from("secret-bytes"),
    };

    pdfLog(capture.logger, "invoice pdf job completed", dirty as never);
    const raw = capture.raw();
    expect(raw).not.toContain("00000000-0000-4000-8000-000000000001");
    expect(raw).not.toContain("storageKey");
    expect(raw).not.toContain("/app/assets/secret");
    expect(raw).not.toContain("SELECT * FROM invoices");
    expect(raw).not.toContain("top-secret-value");
    expect(raw).not.toContain("raw-original-secret");
    expect(raw).not.toContain("raw-message-secret");

    expect(capture.lines()[0]?.["invoicePdf"]).toEqual({ durationMs: 42, capped: false });
  });

  it("preserves allowlisted booleans and enum strings while stripping non-boolean values for boolean fields", () => {
    const capture = createLogCapture();
    pdfLog(capture.logger, "invoice pdf scan completed", {
      category: "deletingDue",
      outcome: "published",
      code: "store_unavailable",
      logCode: "pdf_store_rejected",
      more: true,
      timedOut: false,
      recorded: true,
    });
    pdfLog(capture.logger, "invoice pdf sweep completed", {
      more: "yes",
      timedOut: 1,
      recorded: "true",
    } as never);

    expect(capture.lines().map((l) => l["invoicePdf"])).toEqual([
      {
        category: "deletingDue",
        outcome: "published",
        code: "store_unavailable",
        logCode: "pdf_store_rejected",
        more: true,
        timedOut: false,
        recorded: true,
        capped: false,
      },
      { capped: false },
    ]);
  });

  it("maps PdfCauseError, ConfigurationError, unknown Error, and TypeError via pdfFailureFromError without leaking raw text", () => {
    const capture = createLogCapture();
    const secretCause = new Error("SENSITIVE_DB_PASSWORD_LEAK");

    pdfLogFailure(
      capture.logger,
      "invoice pdf poll failed",
      new PdfCauseError("pdf_store_rejected", { cause: secretCause }),
    );
    pdfLogFailure(
      capture.logger,
      "invoice pdf sweep failed",
      new ConfigurationError("worker", ["INVOICE_PDF_BLOB_S3_BUCKET"], "SECRET_REASON"),
    );
    pdfLogFailure(capture.logger, "invoice pdf scan failed", new Error("RAW_ERROR_MESSAGE"));
    pdfLogFailure(capture.logger, "invoice pdf purge failed", new TypeError("RAW_TYPE_ERROR"));

    const raw = capture.raw();
    expect(raw).not.toContain("SENSITIVE_DB_PASSWORD_LEAK");
    expect(raw).not.toContain("SECRET_REASON");
    expect(raw).not.toContain("RAW_ERROR_MESSAGE");
    expect(raw).not.toContain("RAW_TYPE_ERROR");

    expect(capture.lines().map((l) => l["invoicePdf"])).toEqual([
      { code: "store_unavailable", logCode: "pdf_store_rejected", capped: false },
      { code: "store_unavailable", logCode: "pdf_store_misconfigured", capped: false },
      { code: "store_unavailable", logCode: "pdf_failure_unmapped", capped: false },
      { code: "store_unavailable", logCode: "pdf_failure_unmapped", capped: false },
    ]);
  });

  it("overwrites incoming code and clears incoming logCode when pdfFailureFromError maps logCode to null", () => {
    const capture = createLogCapture();
    pdfLogFailure(
      capture.logger,
      "invoice pdf job failed",
      new PdfCauseError("pdf_db_unavailable"),
      { code: "render_timeout", logCode: "pdf_store_rejected" } as never,
    );

    const invoicePdf = capture.lines()[0]?.["invoicePdf"] as Record<string, unknown>;
    expect(invoicePdf["code"]).toBe("db_unavailable");
    expect("logCode" in invoicePdf).toBe(false);
  });

  it("throws TypeError('invalid_pdf_log_event') on an unknown runtime event without logging it", () => {
    const capture = createLogCapture();
    expect(() => pdfLog(capture.logger, "unknown secret event text" as PdfLogEvent)).toThrow(
      TypeError,
    );
    expect(() => pdfLog(capture.logger, "unknown secret event text" as PdfLogEvent)).toThrow(
      "invalid_pdf_log_event",
    );
    expect(() =>
      pdfLogFailure(capture.logger, "unknown secret event text" as PdfLogEvent, new Error("boom")),
    ).toThrow(TypeError);
    expect(() =>
      pdfLogFailure(capture.logger, "unknown secret event text" as PdfLogEvent, new Error("boom")),
    ).toThrow("invalid_pdf_log_event");
    expect(capture.raw()).toBe("");
  });

  it("swallows sink throws from logger cleanly", () => {
    const throwingLogger = {
      info: () => {
        throw new Error("sink_info_boom");
      },
      warn: () => {
        throw new Error("sink_warn_boom");
      },
      error: () => {
        throw new Error("sink_error_boom");
      },
    } as unknown as PdfTestLogger;

    expect(() =>
      pdfLog(throwingLogger, "invoice pdf job completed", { durationMs: 5 }),
    ).not.toThrow();
    expect(() =>
      pdfLog(throwingLogger, "invoice pdf evidence alert", { uploadLeftUnresolved: true }),
    ).not.toThrow();
    expect(() =>
      pdfLogFailure(throwingLogger, "invoice pdf poll failed", new Error("boom")),
    ).not.toThrow();
  });
});
