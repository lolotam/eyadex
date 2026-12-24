# Eyadex delivery requirements

The [unified policy](../delivery-pipeline.md) governs tiers, assignments, merge permissions and review limits. These requirements supplement it.

## 4. Plan summary after every merge

After every merge, the active plan is reported in three parts:

- «ما تم» — the main tasks that are done, with their PR numbers.
- «الباقي» — each remaining main task, with its sub-tasks underneath and their status.
- «التوصية» — the recommendation.

Side tasks are folded into the plan under their main task, and any roadmap or status file is kept
in sync. Every report ends with exactly these headings: «المطلوب منك»، «الخطوة الجاية اللي أنصح
بيها»، «ملاحظة» — write «مفيش» when there is nothing to add.

## 5. Project gates

Keep applicable Codex, MergePilot, CodeRabbit and Socket checks alongside the unified review. Apply the existing one-hour escalation rule only to advisory bots and disclose omissions. Pre-merge staging trials remain skipped. Light ships with the next release, Medium batches daily and Heavy stages separately where authorized. Before any production migration obtain approval and retain a database snapshot receipt.

Preserve typecheck, lint, tests, node-server build and real Chrome checks for each persona in Arabic and English at 1440px and 390px on application slices. Preserve merge commits, fast-forward synchronization of `lovable` and automatic deploy from `main`.

## 6. What the tiers never change

- Every other rule in `CLAUDE.md` and `CLAUDE.architecture.md` stays in force: forced RLS with its
  negative isolation test, one slice per PR, the merge commit, the 300-line limit (plan files
  excepted, `CLAUDE.md` §4), the security rules and the testing matrix.
- Manual production actions, secrets, production migrations and each HOLD remain under owner control.
