import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { render, screen, type RenderResult } from "@testing-library/react";
import type { ReactNode } from "react";
import { useApi } from "@/shared/api/api-provider";
import type { FinanceApi } from "@/shared/api/finance-client";
import { I18nProvider } from "@/shared/i18n/i18n-provider";
import { usePersona } from "@/shared/persona/persona-provider";
import { invoiceKeys } from "./invoice-queries";
import { InvoicePdfAction } from "./invoice-pdf-action";

/**
 * The invoice PDF test harness (ADR-0044, P26): one mutable state that each test file points its
 * `vi.mock` of the two providers at, so a script swaps the finance calls or the identity between
 * renders without remounting the tree.
 */
export const pdfTest = {
  persona: { kind: "clinic_admin", clinicId: "c", memberId: null } as {
    kind: "clinic_admin" | "doctor" | "receptionist";
    clinicId: string | null;
    memberId: string | null;
  },
  /** The resolved membership id the session carries; part of the flow's scope (#193). */
  membershipId: "membership-1",
  /** The finance part the page calls; replaced by every test with its own script. */
  finance: {} as FinanceApi,
  /** The last code `onErrorChange` reported, as the page's own error line reads it. */
  lastError: null as string | null,
  /** An optional page-side subscriber of the same codes (the test file's error line). */
  report: null as ((code: string | null) => void) | null,
};

/** The Arabic sentences of the control (ar-finance), verbatim. */
export const AR = {
  prepare: "تجهيز PDF",
  open: "فتح PDF",
  stopWaiting: "إيقاف الانتظار",
  checkStatus: "تحقق من الحالة",
  newCopy: "اطلب نسخة جديدة",
  preparing: "جارٍ تجهيز ملف PDF…",
  stillPreparing: "لسه بنجهّز الملف…",
  stopped: "توقف الانتظار. ممكن الملف يكون جاهز؛ تحقق من حالته.",
  offline: "أنت غير متصل بالإنترنت. تحقق من حالة ملف PDF لما ترجع تتصل.",
  hidden: "الصفحة كانت في الخلفية. تحقق من حالة ملف PDF.",
  failed: "تعذّر التجهيز",
  cancelled: "اتلغى التجهيز",
  unavailable: "ملف PDF مش متاح حاليًا",
  retry: "إعادة محاولة فتح PDF",
  errorLine: "تعذّر فتح ملف PDF",
} as const;

/** A finance partial with only the calls the flow under test makes. */
export function financeOf(partial: Partial<FinanceApi>): FinanceApi {
  return partial as unknown as FinanceApi;
}

export function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** A `window.open` stand-in that records `close` and navigation, like the real shared tab. */
export function fakeTab() {
  const value = { closed: false, opener: null, location: { href: "" }, close: vi.fn() };
  value.close.mockImplementation(() => {
    value.closed = true;
  });
  return value as unknown as Window & {
    location: { href: string };
    close: ReturnType<typeof vi.fn>;
  };
}

function Harness({
  invoiceId,
  watchDetail,
  nonce,
}: {
  invoiceId: string;
  watchDetail: boolean;
  nonce: number;
}) {
  // `nonce` only forces React to re-render: an identical element would bail out and the mocked
  // providers (which read `pdfTest` at call time) would never be asked again.
  // The real provider hooks: the test file's `vi.mock` of the two providers points them at
  // `pdfTest`, so the harness and the control always read the same script.
  const api = useApi();
  const { persona } = usePersona();
  // The invoice detail the «new copy» refresh must await: the probe mounts the same query shape
  // as invoice-queries.ts, whose key ends with the caller's resolved member id.
  const detail = useQuery({
    queryKey: [...invoiceKeys.all, "detail", invoiceId, persona.memberId],
    queryFn: () => api.finance.getInvoice(persona, invoiceId),
    enabled: watchDetail,
    retry: false,
  });
  return (
    <>
      <InvoicePdfAction
        invoiceId={invoiceId}
        onErrorChange={(code) => {
          pdfTest.lastError = code;
          pdfTest.report?.(code);
        }}
      />
      {watchDetail && (
        // Not an `output`: it would read as a second `status` region in the queries.
        <div data-testid="detail-probe">
          {detail.isFetching ? "fetching" : detail.data ? "loaded" : "idle"}
        </div>
      )}
    </>
  );
}

/** Renders the control (and optionally the detail probe); the test owns cleanup and unmount. */
export type PdfRender = RenderResult & { rerenderRender: () => void };

export function renderPdf(options?: {
  invoiceId?: string;
  watchDetail?: boolean;
  lang?: "ar" | "en";
  children?: ReactNode;
}): PdfRender {
  const invoiceId = options?.invoiceId ?? "00000000-0000-7000-8000-000000000001";
  localStorage.setItem("eyadex:language", options?.lang ?? "ar");
  let nonce = 0;
  const tree = (at: number) => (
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
        })
      }
    >
      <I18nProvider manageDocument={false}>
        <Harness invoiceId={invoiceId} watchDetail={options?.watchDetail ?? false} nonce={at} />
        {options?.children}
      </I18nProvider>
    </QueryClientProvider>
  );
  const result = render(tree(nonce));
  // Re-renders with fresh props, so a test can change the identity `pdfTest` carries in place.
  return Object.assign(result, {
    rerenderRender: () => result.rerender(tree(++nonce)),
  }) as PdfRender;
}

export const button = (name: string) => screen.getByRole("button", { name });
export const statusRegion = () => screen.getByRole("status");
