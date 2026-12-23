import { describe, expect, it } from "vitest";

import {
  isPdfTerminalJobStatus,
  pdfUploadCleanupDecision,
  type PdfUploadCleanupFacts,
} from "./pdf-cleanup-decision.ts";
import type { PdfArtifactState, PdfUploadState } from "./pdf-publication.ts";

const ALL_JOB_STATUSES = [
  "queued",
  "running",
  "retry_wait",
  "ready",
  "failed",
  "cancelled",
  "superseded",
  "expired",
] as const;

const TERMINAL_STATUSES = new Set(["failed", "cancelled", "superseded", "expired"]);
const ALL_ARTIFACTS: readonly (PdfArtifactState | null)[] = [
  null,
  "ready",
  "expired",
  "deleting",
  "deleted",
];

function facts(overrides: Partial<PdfUploadCleanupFacts> = {}): PdfUploadCleanupFacts {
  return {
    state: "unknown",
    writerStopped: false,
    liveAttempt: false,
    jobTerminal: true,
    artifact: null,
    due: true,
    deadlinePassed: true,
    ...overrides,
  };
}

describe("isPdfTerminalJobStatus", () => {
  it.each(ALL_JOB_STATUSES)("classifies %s correctly", (status) => {
    expect(isPdfTerminalJobStatus(status)).toBe(TERMINAL_STATUSES.has(status));
  });

  it("rejects unknown status strings", () => {
    expect(isPdfTerminalJobStatus("")).toBe(false);
    expect(isPdfTerminalJobStatus("retired")).toBe(false);
    expect(isPdfTerminalJobStatus("FAILED")).toBe(false);
  });
});

describe("pdfUploadCleanupDecision", () => {
  it("leaves a deleted row as final regardless of every other fact", () => {
    for (const writerStopped of [true, false]) {
      for (const liveAttempt of [true, false]) {
        for (const jobTerminal of [true, false]) {
          for (const artifact of ALL_ARTIFACTS) {
            for (const due of [true, false]) {
              for (const deadlinePassed of [true, false]) {
                expect(
                  pdfUploadCleanupDecision(
                    facts({
                      state: "deleted",
                      writerStopped,
                      liveAttempt,
                      jobTerminal,
                      artifact,
                      due,
                      deadlinePassed,
                    }),
                  ),
                ).toEqual({ kind: "leave", reason: "final" });
              }
            }
          }
        }
      }
    }
  });

  it("handles deleting rows strictly by due flag", () => {
    expect(pdfUploadCleanupDecision(facts({ state: "deleting", due: true }))).toEqual({
      kind: "resume",
    });
    expect(pdfUploadCleanupDecision(facts({ state: "deleting", due: false }))).toEqual({
      kind: "leave",
      reason: "waiting",
    });
  });

  it("handles allocated rows by writerStopped, liveAttempt, deadlinePassed then due", () => {
    for (const liveAttempt of [true, false]) {
      for (const due of [true, false]) {
        for (const deadlinePassed of [true, false]) {
          expect(
            pdfUploadCleanupDecision(
              facts({
                state: "allocated",
                writerStopped: true,
                artifact: null,
                jobTerminal: true,
                liveAttempt,
                due,
                deadlinePassed,
              }),
            ),
          ).toEqual({ kind: "leave", reason: "inconsistent" });
        }
      }
    }
    expect(
      pdfUploadCleanupDecision(
        facts({
          state: "allocated",
          writerStopped: true,
          artifact: "ready",
          jobTerminal: true,
        }),
      ),
    ).toEqual({ kind: "leave", reason: "inconsistent" });
    expect(
      pdfUploadCleanupDecision(
        facts({ state: "allocated", liveAttempt: true, deadlinePassed: true, due: true }),
      ),
    ).toEqual({ kind: "leave", reason: "live" });
    expect(
      pdfUploadCleanupDecision(
        facts({ state: "allocated", liveAttempt: false, deadlinePassed: true, due: true }),
      ),
    ).toEqual({ kind: "unproven" });
    expect(
      pdfUploadCleanupDecision(
        facts({ state: "allocated", liveAttempt: false, deadlinePassed: true, due: false }),
      ),
    ).toEqual({ kind: "leave", reason: "waiting" });
    expect(
      pdfUploadCleanupDecision(
        facts({ state: "allocated", liveAttempt: false, deadlinePassed: false, due: true }),
      ),
    ).toEqual({ kind: "leave", reason: "waiting" });
  });

  it("handles unknown rows by writerStopped, artifact state, liveAttempt and due", () => {
    for (const artifact of [null, "expired", "deleting", "deleted"] as const) {
      expect(
        pdfUploadCleanupDecision(
          facts({ state: "unknown", writerStopped: true, artifact, liveAttempt: true, due: false }),
        ),
      ).toEqual({ kind: "delete" });
    }
    for (const liveAttempt of [true, false]) {
      for (const due of [true, false]) {
        expect(
          pdfUploadCleanupDecision(
            facts({ state: "unknown", writerStopped: true, artifact: "ready", liveAttempt, due }),
          ),
        ).toEqual({ kind: "leave", reason: "inconsistent" });
      }
    }
    expect(
      pdfUploadCleanupDecision(
        facts({ state: "unknown", writerStopped: false, liveAttempt: true, due: true }),
      ),
    ).toEqual({ kind: "leave", reason: "live" });
    expect(
      pdfUploadCleanupDecision(
        facts({ state: "unknown", writerStopped: false, liveAttempt: false, due: true }),
      ),
    ).toEqual({ kind: "unproven" });
    expect(
      pdfUploadCleanupDecision(
        facts({ state: "unknown", writerStopped: false, liveAttempt: false, due: false }),
      ),
    ).toEqual({ kind: "leave", reason: "waiting" });
  });

  it("handles uploaded rows by liveAttempt, writerStopped and absence of artifact", () => {
    expect(
      pdfUploadCleanupDecision(
        facts({ state: "uploaded", liveAttempt: true, writerStopped: true, artifact: null }),
      ),
    ).toEqual({ kind: "leave", reason: "live" });
    expect(
      pdfUploadCleanupDecision(
        facts({
          state: "uploaded",
          liveAttempt: false,
          writerStopped: true,
          artifact: null,
          due: false,
        }),
      ),
    ).toEqual({ kind: "delete" });
    expect(
      pdfUploadCleanupDecision(
        facts({ state: "uploaded", liveAttempt: false, writerStopped: false, artifact: null }),
      ),
    ).toEqual({ kind: "leave", reason: "inconsistent" });
    for (const artifact of ["ready", "expired", "deleting", "deleted"] as const) {
      expect(
        pdfUploadCleanupDecision(
          facts({ state: "uploaded", liveAttempt: false, writerStopped: true, artifact }),
        ),
      ).toEqual({ kind: "leave", reason: "inconsistent" });
    }
  });

  it("handles published rows across writerStopped, artifact state and job terminal flag", () => {
    expect(
      pdfUploadCleanupDecision(
        facts({ state: "published", writerStopped: true, artifact: "ready", jobTerminal: true }),
      ),
    ).toEqual({ kind: "retire_and_delete" });
    expect(
      pdfUploadCleanupDecision(
        facts({ state: "published", writerStopped: true, artifact: "ready", jobTerminal: false }),
      ),
    ).toEqual({ kind: "leave", reason: "live_artifact" });
    expect(
      pdfUploadCleanupDecision(
        facts({ state: "published", writerStopped: true, artifact: "expired", jobTerminal: false }),
      ),
    ).toEqual({ kind: "delete" });
    for (const artifact of [null, "deleting", "deleted"] as const) {
      expect(
        pdfUploadCleanupDecision(
          facts({ state: "published", writerStopped: true, artifact, jobTerminal: true }),
        ),
      ).toEqual({ kind: "leave", reason: "inconsistent" });
      expect(
        pdfUploadCleanupDecision(
          facts({ state: "published", writerStopped: true, artifact, jobTerminal: false }),
        ),
      ).toEqual({ kind: "leave", reason: "inconsistent" });
    }
    for (const artifact of ALL_ARTIFACTS) {
      for (const jobTerminal of [true, false]) {
        expect(
          pdfUploadCleanupDecision(
            facts({ state: "published", writerStopped: false, artifact, jobTerminal }),
          ),
        ).toEqual({ kind: "leave", reason: "inconsistent" });
      }
    }
  });

  it("does not mutate the facts object passed to it", () => {
    const states: readonly PdfUploadState[] = [
      "allocated",
      "unknown",
      "uploaded",
      "published",
      "deleting",
      "deleted",
    ];
    for (const state of states) {
      const input = Object.freeze(facts({ state }));
      expect(() => pdfUploadCleanupDecision(input)).not.toThrow();
    }
  });
});
