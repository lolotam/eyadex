# Retire an unsafe PDF renderer before the next claim (#200)

Heavy, approved 2026-12-21 with concurrent failure tests and an independent
review. This follows #191 and ADR-0039. No activation, wiring, migration,
storage provisioning or change to the public invoice API.

## Contract

A document result and the lifetime of its renderer are independent. When
cleanup cannot be confirmed, expose the instance's irreversible retirement
even if this render reports a size error, another document failure or a
successful sibling result. Keep the existing failure codes and bytes.

The worker must check retirement before calling the store. A claim already
increments the attempt counter, so probing with another invoice is too late.
Keep a single worker operation in flight per renderer across clinics, from
before the claim through completion of the leased operation. No additional
global limit applies to unrelated renderers. Do not reuse a retired instance
or replace it until the old worker and its children are safely contained.

## Steps and evidence

1. Exercise the existing cleanup paths with deterministic group probes and
   real child exits. Show the missing signal on the old runtime.
2. Forward the existing state through the shared Typst renderer and worker
   port. Keep the API's execution limits and failure mapping unchanged.
3. Add an unregistered admission boundary. Prove that a second clinic with
   one attempt left never reaches the store during an overlapping operation
   or after retirement. Cover recovery after a normal refusal and an empty
   or failed claim. A healthy parallel child must keep its bytes.
4. Run package checks, review the final diff independently, resolve findings
   and verify exact-head CI. P4b-3 owns registration and process supervision.
