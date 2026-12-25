<!-- LOVABLE:BEGIN -->

> [!IMPORTANT]
> This project is connected to [Lovable](https://lovable.dev). Avoid rewriting
> published git history — force pushing, or rebasing/amending/squashing commits
> that are already pushed — as it rewrites history on Lovable's side and the
> user will likely lose their project history.
>
> Commits you push to the connected branch sync back to Lovable and show up in
> the editor, so keep the branch in a working state.

<!-- LOVABLE:END -->

# AGENTS.md — entry point for Codex, Lovable and every other agent

Read these files fully, in this order, before any task or any review:

1. [`CLAUDE.md`](./CLAUDE.md) — day-to-day rules (workflow, delivery loop, DB, API, security, testing)
2. [`CLAUDE.architecture.md`](./CLAUDE.architecture.md) — where code goes and what it may import
3. [`docs/PRD-Eyadex-MVP.md`](./docs/PRD-Eyadex-MVP.md) — product scope, user stories, decisions
4. [`.lovable/plan/marketing-landing.md`](./.lovable/plan/marketing-landing.md) — marketing site spec
5. [`docs/specs/delivery-tiers.md`](./docs/specs/delivery-tiers.md) — project checks and overrides for the delivery loop

The names say "CLAUDE", but the rules apply to every agent equally.

## Unified delivery pipeline v1.0

Before starting or accepting a handoff, every manager, implementer, test author and reviewer
must read the [project constitution](.specify/memory/constitution.md). Include its path and
applicable constraints in delegated briefs. Reply to the owner in Arabic throughout, including
progress, questions, decision cards and reports. Use English only for technical terms and
exact identifiers.

Read the [binding delivery policy](docs/delivery-pipeline.md) before starting. The manager selects and starts Light, Medium or Heavy automatically. Medium and Heavy require an independent test author and at most three shared Neon High and Codex Bot rounds. Further rounds need owner approval. P0/P1 block merge. Track safely deferred P2/P3 in GitHub.

Managers may merge all tiers after green CI and required reviews, including existing automatic deployment on merge. Preserve local checks and holds. Manual deployments and production migrations need separate approval. This policy replaces earlier tier-selection, staffing, review-count and routine merge instructions.

- **Plan summary after every merge** — «ما تم» / «الباقي» / «التوصية»; every report ends with «المطلوب منك»، «الخطوة الجاية اللي أنصح بيها»، «ملاحظة».

## Review guidelines

When reviewing a pull request, report only real defects, ranked by severity. Check first:

- patient data reachable from the platform area, the platform API or the `eyadex_platform` DB role
- a clinic table without forced RLS and a negative isolation test in the same PR
- a token, secret, password or real phone number in code, tests, logs or audit snapshots
- a mock or API method that skips the permission check order (`CLAUDE.architecture.md` §3)
- a screen importing an adapter (`apps/web/src/shared/api/mock/*` or `apps/web/src/shared/api/http/*`), or business logic inside a React component
- hardcoded UI strings, left/right CSS, checks on role names instead of permissions, hard deletes
- the word "كاشير"/"Cashier", or "المريض/المرضى" in Arabic UI copy (use "المراجع/المراجعون")

## Quick rules (Lovable-maintained)

- The product brand is `Eyadex` in both languages and its domain is `eyadex.com`; `clinic` remains the business-domain term in code and URLs.
- Lovable's part is frontend only (`apps/web`): no Lovable Cloud, no Supabase, no database access, no server functions with business logic. The backend exists (`apps/api` + `apps/worker`, NestJS on Fastify; `packages/db`) and belongs to the orchestrator.
- All data goes through the `ApiClient` interface (`apps/web/src/shared/api/api-client.ts`) via `useApi()`; screens never import an adapter; build-time `VITE_API_MODE` (default `mock`) picks mock or HTTP (`shared/api/http/`, API-schema `safeParse`) — preview and tests keep the mock.
- Zod schemas in `packages/contracts` (alias `@eyadex/contracts/*`) are the single source of types for forms and the API client.
- Folders are named after the business (`apps/web/src/platform`, `branches`, `users`, `roles`, `patients`, `audit`, `settings`, `shared`); never `utils/helpers/common/misc/services/models` — keeps the domain readable.
- Route files are thin: head() + component re-export only — pages live in business folders.
- UI visibility is driven by permission strings `action:resource:scope` via `can()`, never by role names — roles are user-editable.
- All UI text goes through i18n keys (`apps/web/src/shared/i18n`); use logical CSS (ps/pe/ms/me/start/end) only — Arabic RTL is the default.
- Browser storage (persona, language, mock DB) is read in effects only — avoids SSR hydration mismatches.
- `db/sql/*.sql` is the SQL baseline applied to the production database (2026-10-03); every schema change adds a new numbered file here in the same PR (applied files are never edited), and is applied by the orchestrator after review. It stays the only way to change a database: drizzle-kit is inspection only (ADR-0024).
- One component per file, max 300 lines per file.
- The visual system uses flat clinical surfaces, compact 8px-or-less radii, thin borders, and semantic tokens; deep teal is reserved for actions, active states, and focus — keeping dense administration screens calm and scannable.
- Marketing site (/ and /en, apps/web/src/marketing, scoped .mk styles): follow .lovable/plan/marketing-landing.md.
- Eyadex serves every clinic specialty with one shared core; specialty-specific sections are roadmap additions, and the default front-desk role key is `receptionist`.
- Finance F2 and F3 error codes are in the web error catalogue (`webErrorCodeSchema`): both adapters raise them as their own code (`financeError(code)` for F2 in the mock), and screens read `errors.<code>` through `errorKeyOf`. F3 export refusals include `export_busy` and `export_amount_too_large`; they do not use the `unknown` fallback.
- The F3 reports mock (`shared/api/mock/mock-report-*.ts`) mirrors the API's report access order (guard → route key → query → report scope and covering keys → branch filter) and builds every report from the mock state; the report-only stored fields (invoice day, discount authors, line ids, allocation day) never reach an invoice answer.
- Payments live in `apps/web/src/payments`; the invoice page receives the payment panel as a route slot, so `invoices/` and `payments/` never import each other (ADR-0030).
- Cash closings live in `apps/web/src/cash-closings` and import no other business area; branch names come from the payments branch options through the `ApiClient`, keeping area boundaries intact.
- On-screen finance reports live in `apps/web/src/report-exports/screens` (same area as exports, so the screens reuse the export form and branch options without crossing an area boundary); a report card shows only when its screen exists and `reportPermissionScope` opens it.
- The platform audit API builds its rows from platform events plus clinic entries that are administrative and not about a patient, filtered at the source — so patient activity can never reach the platform, whatever the UI asks.
