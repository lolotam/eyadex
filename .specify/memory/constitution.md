# Eyadex Constitution

## Core Principles

### I. Clinic isolation

Keep patient data outside the platform area, API and database role. Each new tenant table
requires forced row-level security and a negative isolation test in the same change.

### II. Consistent product behavior

Keep permission checks in the same order in the API and the web mock. Check each affected
persona in Arabic and English at both required widths. Follow the [slice definition of
done](../../CLAUDE.architecture.md#9-definition-of-done-for-a-slice).

### III. Evidence before integration

The manager records scope, risk tier and acceptance checks before work. For Medium and
Heavy, a separate test author works from the specification and owns all test changes.
The application implementer writes application code only. Preserve that separation during
fixes and escalation. Check the current revision and required reviews before merging.

### IV. Owner communication

Use Arabic for every message to the owner, including progress updates, questions, decision
cards, explanations and final reports, even when the request is in English. Keep English
only for technical terms, tool and model names, commands, paths, code identifiers, exact
UI labels and errors. Explain their meaning in Arabic. Keep project conventions for code,
commits and repository documentation.

### V. Release authority

Honor explicit holds, release prerequisites and project-specific checks. An approved
merge can trigger its existing automatic deployment. Manual deployment and production
migrations require separate owner approval, including a merge that applies a migration.
Report delivery and verified deployment separately.

## Project constraints

Use a merge commit. Preserve the published history of main and Lovable. Synchronize Lovable by
fast-forward only. If the histories diverge, preserve both and report the pending
reconciliation. Retain the [project gates](../../docs/specs/delivery-tiers.md#5-project-gates)
and feature holds.

## Development workflow

Read this constitution at task start and on handoff. The manager includes its path and
relevant constraints in each brief. Before implementation and during review, check the
plan and proposed changes against them. Resolve conflicts before proceeding.

The [delivery policy](../../docs/delivery-pipeline.md) defines roles, checks and review
limits. For ordinary Medium work, planning includes producing and checking the task list.
Keep the complete Heavy workflow and stronger project requirements.

## Governance

Record owner-approved amendments here and explain their scope in the pull request.
Increment the major version for incompatible changes, the minor version for additions,
and the patch version for clarifications. Update the amendment date and check the links
in [AGENTS.md](../../AGENTS.md) and [CLAUDE.md](../../CLAUDE.md). An unresolved conflict
with an owner decision or a hold must be raised with the owner before the affected action.

**Version**: 1.0.0 | **Ratified**: 2026-12-22 | **Last Amended**: 2026-12-22
