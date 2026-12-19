# P3a ledger isolation fix round

Heavy, PR #177. Owner exception for this round — Codex writes the
[specification](../../specs/invoice-pdf-ledger-isolation.md), plan and implementation, then
reviews the result with Antigravity Gemini 4 Neon on high and fixes verified findings.

1. Keep the non-PDF checks unconditional. Guard the PDF fixtures and probes together, preserve
   deferred capacity enforcement and make the included and skipped outcomes distinguishable.
2. Test tenant visibility in both directions and with empty context. Pair each rejected write
   with the equivalent permitted insert in tenant B. Check move and delete privileges before
   the existing mutation suite resets the role.
3. Check real login denials. Exercise the pre-0077 path in the existing isolated role preflight
   and require the included outcome in the full-capacity rollback test.
4. Update ADR-0038 and the database section of the architecture guide. Preserve applied SQL
   checksums. Record deferred retention, deployment and harness work separately.
5. Run the SQL suite on disposable PostgreSQL 18, the ledger proofs, package checks and local
   review. Push a normal commit. Review the candidate with Neon, address findings and require
   green CI on the final head.
6. Present the migration merge card after the gates. Merge by merge commit on approval.
   Keep production migration, dependent releases and worker activation on hold. No production
   runner invocation until separately approved with a snapshot receipt and bounded lock plan.
