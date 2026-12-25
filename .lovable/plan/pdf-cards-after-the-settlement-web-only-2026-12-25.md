# PDF cards after the settlement (web only)

Start when `lovable` holds all of `main` (step 5 of `docs/specs/lovable-settlement-plan.md`). Scope: `apps/web` and its tests only. No contract, API, worker, SQL or dependency change: a contract you need is asked for in the plan, and the orchestrator adds it. The mock adapter stays and mirrors the API, check for check.

Read first: `CLAUDE.md` §4 and §7; `AGENTS.md` ("Quick rules (Lovable-maintained)"); `.lovable/review-lessons.md`; `.lovable/plan/remaining-web-work-before-and-after-the-pdf-sync-2026-11-13.md`; `.lovable/plan/plan-card-1-b-reduced-card-b-pdf-not-available-yet-message-2026-11-13.md`.

## Card B — "PDF not available", from the API's marker

**What the API sends today.** While the invoice PDF pipeline and the receipt renderer are off (the release default), the three invoice routes and `GET /v1/payments/:id/pdf` answer 503 with `{ code: "unknown", message_ar, message_en, details: { code: "pdf_unavailable" } }` (#182). The web keeps that marker: the error is `ApiError("unknown", undefined, { code: "pdf_unavailable" })` (`shared/api/http/http-errors.ts:44-50`, pinned by `shared/api/http/__tests__/invoice-pdf-errors.test.ts`). Both buttons then call `errorCodeOf` (`shared/api/api-error.ts:19-21`), which answers `"unknown"`. So the invoice page shows «تعذّر فتح ملف PDF — حدث خطأ ما» and the receipt page «حدث خطأ ما».

**What to change.**

1. `shared/api/api-error.ts`: add `isPdfUnavailable(error)`, shaped like `isWhatsappUnavailable` (`:27-31`). True for an `ApiError` whose `code` is `"unknown"` and whose `details.code` is `"pdf_unavailable"`. No HTTP status is read: a 503 without the marker stays `unknown`.
2. `invoices/invoice-pdf-action.tsx` and `payments/receipt-pdf-action.tsx`: on error, test `isPdfUnavailable` before `errorCodeOf`, and report a third state (`"unavailable"`) to the page. The shape of that state is yours; every other error keeps the `errorCodeOf` path.
3. `invoices/invoice-page.tsx` has 268 lines after Card 1(b), and the cap is 300. If the banner grows past the cap, move it to its own file, `invoice-pdf-banner.tsx`.
4. The banner is neutral (information), not destructive, and is read once. The button keeps its label.

**Copy.** The keys are proposals; each key lands in ar and en in the same commit.

| Key                                  | ar                                                                                              | en                                                                                                                    |
| ------------------------------------ | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `finance.detail.pdfUnavailableTitle` | «ملف PDF مش متاح حاليًا»                                                                        | "PDF currently unavailable"                                                                                           |
| `finance.detail.pdfUnavailableBody`  | «إنشاء ملفات PDF للفواتير غير متاح على السيرفر الآن. حاول لاحقًا، أو اطبع الفاتورة من المتصفح.» | "Invoice PDFs can't be created on the server at the moment. Try again later, or print the invoice from your browser." |
| `payments.receipts.pdfUnavailable`   | «ملف PDF لهذا الإيصال غير متاح حاليًا. حاول لاحقًا.»                                            | "The PDF for this receipt isn't available right now. Try again later."                                                |

- The title is the sentence the P5 plan fixed for the off state (`docs/superpowers/plans/2026-12-25-p5-invoice-pdf-request-status-download.md`, "Handoff contract for the web"). The body is a proposal.
- The last sentence of the invoice body stays only if the browser check shows that the invoice page prints correctly.
- Say "not available right now", never "coming soon": the same answer arrives when a server dependency is down.
- Put the two invoice keys in `en-finance.ts` and `ar-finance.ts` (165 and 166 lines) and the receipt key in `en-payments.ts` and `ar-payments.ts`. Never add a line to `ar.ts`: it is at 300, the cap.

**Tests.** Each fails without its change.

- `isPdfUnavailable`: true for the error above; false for `new ApiError("unknown")`, for `pdf_render_failed`, and for a plain `Error`.
- Invoice page, ar and en: with `api.finance.pdf` rejecting with that error, the page shows the new title and body and not «حدث خطأ ما»; with `pdf_render_failed` it shows the old «تعذّر فتح ملف PDF — …»; with a plain `unknown` it shows the old text.
- Receipt page: the same three.
- The Card 1(b) tests still pass: the status region mounted and empty before the click, the announcement, the focus return.

## Card 1(b), the rest: the receipt page and both PDF buttons

Files: `payments/receipt-details.tsx` (104 lines), `payments/receipt-pdf-action.tsx` (83), `invoices/invoice-pdf-action.tsx` (90), and `payments/invoice-payment-panel.tsx` and `invoice-movements.tsx`, which render inside the invoice page.

Checks on each screen, Arabic and English, 1440 px and 390 px, as clinic admin and as doctor, through the normal screens of the preview (the mock, seed unchanged):

- Tab order, with a visible focus frame and a name on every control; icons hidden from screen readers.
- Focus returns after a dialog, after the send menu, and after a PDF error.
- Tap targets of at least 44 px at 390 px; no horizontal page scroll at 390 px.
- The pending status is announced.
- The print output of the invoice page and of the receipt page: no app chrome, the table not cut across pages.

Fix only what the browser confirms, one commit per fix group, with a test that fails without it.

**One known defect closes here (#193).** `receipt-pdf-action.tsx:20-27` resets and closes the tab when `paymentId`, `persona.kind`, `persona.clinicId` or `persona.memberId` changes. A role persona with `memberId: null` resolves to the first active account holding that role (`packages/contracts/src/session.ts`). If that account changes while a download is in flight, none of the four changes and the late answer is shown. Include the membership id the session resolved in those dependencies, or invalidate on it. Test: the persona stays fixed, the resolved session member changes while the request is held back, and the late file is neither shown nor left open.

## Card 2c — the i18n provider warning

`shared/i18n/i18n-provider.tsx:87` exports `useI18n` beside `I18nProvider` (`react-refresh/only-export-components`).

- Move `I18nProvider` into `shared/i18n/i18n-language-provider.tsx`.
- `i18n-provider.tsx` keeps the context and `useI18n`, and exports no component.
- The 258 files that import `useI18n` keep their path.
- Repoint the files that import `I18nProvider`: 77 on `main` when this was written (`routes/__root.tsx`, three test kits, the rest tests). Count them with `grep -rl I18nProvider apps/web/src` before you start.
- No test mocks the module by path. Run the touched test files as focused runs.

Do not touch `shared/api/api-provider.tsx`: its warning is kept on purpose (commit `6a4584ad`).

## Card 3 — the invoice PDF request flow, before any activation

Not in this round. It is written here because no activation can happen without it.

With the pipeline on, the API works in three steps (`packages/contracts/src/finance-invoice-pdf.ts`):

- `POST /v1/invoices/:id/pdf`, with one `Idempotency-Key` header and the body `{}`, answers `{ status }`: 202 for `pending`, 200 for any other status.
- `GET /v1/invoices/:id/pdf/status` answers `{ status }` with `pending`, `ready`, `request_required`, `failed` or `cancelled`.
- `GET /v1/invoices/:id/pdf` answers `409 pdf_pending` while a PDF is being made and `409 pdf_request_required` when there is none to deliver (`apps/api/src/modules/billing/domain/invoice-pdf-download.ts:69-71`).

The web has none of it today. `FinanceApi` declares only `pdf` (`shared/api/finance-client.ts:82`), and the mock renders a file directly (`shared/api/mock/mock-finance.ts:173-188`). The four codes `pdf_pending`, `pdf_request_required`, `pdf_busy` and `pdf_render_failed` are already in the web catalogue with both messages.

**The contract is already written:** the section "Handoff contract for the web" of `docs/superpowers/plans/2026-12-25-p5-invoice-pdf-request-status-download.md`. Read it in full before the card; it is not reopened here. In short: `finance-client.ts` adds `requestInvoicePdf(persona, invoiceId, idempotencyKey)` and `invoicePdfStatus(persona, invoiceId)`; one click submits once and the button is disabled at once; only the status is polled, 2 s after each answer for the first 30 s, then every 5 s, and never past 6 minutes; a ready file is opened by a fresh click, never by the poll itself; a `409 pdf_pending` on open resumes the polling, `request_required` asks for a new copy, and a 429 waits for `Retry-After`; the mock gets a deterministic test mode that the preview does not turn on by default.

## Order, checks and handoff

1. Card B: the helper and its test, then one commit per screen (invoice, receipt).
2. Card 1(b): one commit per confirmed fix; #193 in one commit.
3. Card 2c in one commit.
4. After each commit: `pnpm --filter @eyadex/web typecheck`, `lint` with 0 errors, Prettier on every touched file, and the focused tests of the touched files. One full web test run at the end, split by folder.
5. Handoff: the files changed; the tests run, with counts; each browser check with what you saw at 1440 px and 390 px in both languages; and what you could not verify (the Node 24 build, staging, a real printer, a screen reader).

Hard rules: `apps/web` only. Files of at most 300 lines, one component per file. Every string is an i18n key in ar and en. «المراجع / المراجعون», never «المريض»; `Eyadex` in Latin letters. Logical CSS only (`ps-`, `pe-`, `ms-`, `me-`, `start`, `end`). shadcn/ui and lucide icons. Data only through `useApi()`. Browser storage is read in effects only. No new library and no lockfile change. Hiding a button is never protection.
