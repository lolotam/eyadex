import type { PdfArtifactState, PdfUploadState } from "../domain/pdf-publication.ts";

export interface ScanShapeCase {
  readonly label: string;
  readonly state: PdfUploadState;
  readonly writerStopped: boolean;
  readonly live: boolean;
  readonly artifact: PdfArtifactState | null;
  readonly due: boolean;
  readonly deadlinePassed: boolean;
}

const s = (
  label: string,
  state: PdfUploadState,
  writerStopped: boolean,
  live: boolean,
  artifact: PdfArtifactState | null,
  due: boolean,
  deadlinePassed: boolean,
): ScanShapeCase => ({ label, state, writerStopped, live, artifact, due, deadlinePassed });

export const SCAN_SHAPE_CASES: readonly ScanShapeCase[] = [
  s("deleting due", "deleting", true, false, null, true, true),
  s("deleting waiting", "deleting", true, false, null, false, true),
  s("stamped unknown no artifact", "unknown", true, false, null, false, true),
  s("stamped unknown expired artifact", "unknown", true, false, "expired", false, true),
  s("stamped unknown deleting artifact", "unknown", true, false, "deleting", false, true),
  s("stamped unknown deleted artifact", "unknown", true, false, "deleted", false, true),
  s("stamped unknown ready artifact", "unknown", true, false, "ready", true, true),
  s("uploaded orphan", "uploaded", true, false, null, false, true),
  s("uploaded live", "uploaded", true, true, null, true, true),
  s("uploaded unstamped", "uploaded", false, false, null, true, true),
  s("uploaded with expired artifact", "uploaded", true, false, "expired", true, true),
  s("published expired artifact", "published", true, false, "expired", false, true),
  s("published ready artifact", "published", true, false, "ready", true, true),
  s("published deleting artifact", "published", true, false, "deleting", true, true),
  s("published deleted artifact", "published", true, false, "deleted", true, true),
  s("published no artifact", "published", true, false, null, true, true),
  s("published unstamped expired artifact", "published", false, false, "expired", true, true),
  s("allocated expired due", "allocated", false, false, null, true, true),
  s("allocated future deadline", "allocated", false, false, null, true, false),
  s("allocated expired not due", "allocated", false, false, null, false, true),
  s("allocated live", "allocated", false, true, null, true, true),
  s("allocated stamped", "allocated", true, false, null, true, true),
  s("unstamped unknown due", "unknown", false, false, null, true, true),
  s("unstamped unknown not due", "unknown", false, false, null, false, true),
  s("unstamped unknown live", "unknown", false, true, null, true, true),
  s("stamped unknown live", "unknown", true, true, null, false, true),
  s("stamped unknown before deadline", "unknown", true, false, null, false, false),
  s(
    "published expired artifact before deadline",
    "published",
    true,
    false,
    "expired",
    false,
    false,
  ),
  s("deleting due before deadline", "deleting", true, false, null, true, false),
];
