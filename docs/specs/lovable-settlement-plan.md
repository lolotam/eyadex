# Lovable settlement: the plan and its risks

Prepared on 2026-12-25 as preparation only. Nothing described here was pushed, merged or deployed from
the session that wrote it. Every step that moves `main`, `lovable`, `staging` or production is the owner's
approval (ADR-0021; CLAUDE.md §2.1 and §11).

## 1. Where the branches stand

Read on 2026-12-25 against `main` `27a68aa1`:

| What                                   | On 2026-12-25                                                                                                                                                                                |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `main`                                 | `27a68aa1`                                                                                                                                                                                   |
| `lovable`                              | `90683a1e`: five commits that `main` does not have, 359 behind it; merge base `46e84dd2`                                                                                                     |
| Pull request #183 (`lovable` → `main`) | Its head is the `lovable` head: 17 files, +370 −49, opened on 2026-11-13. GitHub reports no conflict with `main`.                                                                            |
| `staging`                              | `2052d333`: 21 commits that `main` does not have. It already contains the Card 1(b) head `f8c6dbfb`, added on 2026-11-14 for a staging check whose result is not recorded in the repository. |

The five commits of `lovable`:

| Commits                | What they hold                                                                                                                                                                                                                                                                                                   | State                                                                                               |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `31296f33`, `1c68eaf1` | Lovable's plan file, renamed in the next commit                                                                                                                                                                                                                                                                  | with Card 1(b)                                                                                      |
| `c8b07d2a`, `f8c6dbfb` | Card 1(b) on the invoice page: tap targets of at least 44 px below 640 px, a status region that stays mounted, the banner icon hidden from screen readers, two tests. The first commit also had a "PDF not available" message; the second withdrew it until the API sends a marker (#182, merged on 2026-12-24). | Reviewed on 2026-11-14: MergePilot found nothing on `f8c6dbfb`.                                     |
| `90683a1e`             | The payments print, 12 files: a Print button, a summary of the filters above the table, print styles, tests. Auto-saved when the Lovable session was suspended.                                                                                                                                                  | **Must not merge unchanged (owner, 2026-11-14).** Five review threads are open, all on this commit. |

The five open threads name two defects. Both are still in the code of `90683a1e`:

- Printing during a filter change pairs the new filter summary with the previous rows: the list keeps its
  placeholder rows while the new ones load, and the Print button stays enabled (`payments-content.tsx:30`,
  `receipts-content.tsx:66` and `:87`, `refunds-content.tsx:54` and `:74`). Four threads.
- The print styles open only their own scroll container. The table's two inner wrappers keep
  `overflow-hidden` and `overflow-auto`, so wide columns are cut (`payments-print.css:21`,
  `shared/table/data-table.tsx:39`, `components/ui/table.tsx:7`). One thread.

Pull request #185 is the corrected print: a spec, a plan and a page collector that nothing calls yet. Its
own review holds a `HIGH` finding: with more than 20 matches the document omits every other page.

## 2. What a merge costs today: two trial merges

Both were made locally in a detached worktree and never pushed. Each merges the `main` of that moment into
the named head, which gives the tree GitHub would merge.

| Gates on the merged tree        | All of #183 (`90683a1e` + `main` `7ee58c7a`)             | Card 1(b) alone (`f8c6dbfb` + `main` `3245aeeb`)         |
| ------------------------------- | -------------------------------------------------------- | -------------------------------------------------------- |
| Conflicts                       | None. The tree differs from `main` by those 17 files.    | None. Five files, +117 −16.                              |
| Web typecheck and lint          | 0 errors; two warnings that are already on `main`        | 0 errors; the same two warnings                          |
| Web unit tests                  | 300 files, 2,233 tests passed                            | 299 files, 2,230 tests passed                            |
| Web build, `node-server` preset | Passed                                                   | Passed                                                   |
| Prettier on the changed files   | The code is clean; Lovable's plan file is not formatted. | The code is clean; Lovable's plan file is not formatted. |

The two warnings are `shared/api/api-provider.tsx:8` (kept on purpose: 67 test mocks import `useApi` from
that path, commit `6a4584ad`) and `shared/i18n/i18n-provider.tsx:87` (web Card 2c). Neither comes from
#183.

## 3. What the trial merges do not settle

- The five threads above. The gates pass because no test covers those two defects.
- Anything a browser shows: the tap targets, the announced status, the focus return, the print output.
  That is the staging check of section 5.
- The checks of #183 itself, which date from November. A pull request opened now runs them on the current
  base.

## 4. Two ways to settle

**A. Card 1(b) first; the print after it (recommended).** The reviewed part reaches `main` on its own, and
`lovable` is brought to `main` plus the one checkpoint. The print is then finished on `lovable` as its own
slice, with the spec and plan of #185. Nothing is rewritten, and no user sees the two defects. **A departs
from one written rule:** CLAUDE.md §2.1 step 3 opens a Lovable slice's pull request from `lovable`, and A
opens the Card 1(b) pull request from another branch, because the head of `lovable` carries the checkpoint.
The owner accepts that departure, or takes B.

**B. Without any departure.** First `lovable` is brought to `main` plus the checkpoint, then the print is
finished on `lovable`, then all of #183 merges and `lovable` is fast-forwarded to `main`. Card 1(b) then
waits for the print.

Both need the same gates: green checks, an independent review, the staging check, then the merge.

## 5. The steps of A

0. **Before anything moves.** The owner closes every Lovable session on the project until step 5 is done,
   so nothing is pushed to `lovable` in the middle. The owner also says who runs the staging check: himself,
   or the manager session once its hold on the environments is lifted.
1. **A branch for Card 1(b).** `T3-CODE/lovable-card-1b` at `f8c6dbfb`, a commit already on `lovable`,
   then one merge of `main` into it. On 2026-12-25 that merge had no conflict against `main` `3245aeeb` (the second trial merge of section 2); `main` will have moved on the day, so it is made again.
2. **Its pull request into `main`:** five files, web only, Medium. An independent review reads the diff; a
   test exists for each change. Every check is green on the final head.
3. **Staging check (ADR-0021; runbook §11).** The head brings no `db/sql` file. The head does not contain
   the SHA `staging` runs, so the promotion is one merge commit of the head into `staging`, pushed as a
   fast-forward, the way heads were added to `staging` before (for example `d8ded8c3`). That merge has no conflict and its tree
   is exactly the head's tree: the 21 commits of `staging` change nothing that `main` lacks (measured with
   `git merge-tree --write-tree origin/staging <head>`; measure again at the time). Then the smoke test. On
   `staging-app.eyadex.com`, as clinic admin and as doctor, in Arabic and English at 1440 px and 390 px,
   check the invoice page: the header actions are at least 44 px high at 390 px; the status region is in
   the page before the click and empty; "Preparing PDF…" is announced; after the PDF error the banner is
   read once and focus is back on the button; the page prints as before.
4. **Merge with a merge commit.** `main` then auto-deploys, so this is a production release of the invoice
   page change. The owner verifies it on production, read only.
5. **Bring `lovable` to `main` plus the checkpoint.** `git fetch origin main lovable`; merge `origin/main`
   into `origin/lovable` (`90683a1e`) with one merge commit and push it to `lovable`, which is a
   fast-forward of that branch. On 2026-12-25 that merge had no conflict (the first trial merge of
   section 2); it is made again on the day. Lovable then holds all of `main`, so the files
   it held for the PDF stack are free for the cards.
6. **The print becomes the only change of #183.** It is finished on `lovable` with new commits, tests
   first, following `docs/superpowers/specs/2026-11-14-payments-print-design.md` and its plan (both in
   #185): printing waits until the rows match the filters, every filtered page is collected, and the two
   inner wrappers are opened for print. Then #183 merges with a merge commit and `lovable` is
   fast-forwarded to `main`. #185 is closed unmerged once its spec, plan and collector are carried over
   (the owner's call).

## 6. The steps of B

1. Step 5 of A, first: `lovable` is brought to `main` plus the checkpoint.
2. The print is finished on `lovable` as in step 6 of A.
3. Green checks on the new head, an independent review, and the staging check of A's step 3 on that head
   (the whole candidate merges into `staging` as cleanly: measured).
4. #183 merges with a merge commit and `lovable` is fast-forwarded to `main`. Card 1(b) reaches production
   with it. #185 is closed by the owner.

## 7. Risks

- **The `staging` pointer.** It no longer sits on a commit of `main`, so a promotion is a merge into
  `staging`, not a push of the head itself. Putting `staging` back on a commit of `main` would be a
  `--force-with-lease` push, which ADR-0021 reserves for a rollback.
- **A production release at the merge.** The merge changes the invoice page for every clinic (A), and in B
  adds a Print button on three lists. The change is reviewed, and nothing else in that release is new.
- **The Lovable sync.** `lovable` moves by about 360 commits. Do it with no Lovable session open.
- **The checkpoint stays on `lovable`**, with its two defects, until the print is finished. It is not on
  `main`, so no user sees it; Lovable's preview does.
- **Activation depends on web work.** With the invoice PDF pipeline on, the direct download of an invoice
  answers `409 pdf_pending` while a PDF is being made and `409 pdf_request_required` when there is none to
  deliver (`apps/api/src/modules/billing/domain/invoice-pdf-download.ts:69-71`; the statuses in
  `apps/api/src/shared/errors.ts:92-93`). The web must send the request and read the status before any
  activation. Its contract is the section "Handoff contract for the web" of
  `docs/superpowers/plans/2026-12-25-p5-invoice-pdf-request-status-download.md`; the cards brief
  `.lovable/plan/pdf-cards-after-the-settlement-web-only-2026-12-25.md` places it in the order of work.

## 8. Rollback lines

- Before the merge into `main`: close the pull request; put `staging` back to `2052d333` with
  `--force-with-lease`.
- After that merge: a forward pull request that reverts it (web only, reviewed), then bring `lovable` to
  `main` again. `main` and `lovable` never move back (CLAUDE.md §11).
- The push to `lovable` cannot rewrite history: it is a fast-forward. If Lovable's editor does not take
  the sync, nothing on `main` changes; the owner asks Lovable to re-index.

## 9. Not verified from here

No browser was opened and no environment was read for this document. The tap targets, the announcements,
the focus return, the print output, the staging promotion and the Lovable sync are steps to run, not
results. The two trial merges, the two merges into `staging` and their gates are the only measurements.
