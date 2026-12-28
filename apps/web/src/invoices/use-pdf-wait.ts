import { useEffect, useRef } from "react";
import { usePersona, useSession } from "@/shared/persona/persona-provider";
import { startWait, type Wait } from "./invoice-pdf-wait";

/**
 * Who is asking and about which invoice. A late answer for another scope belongs to nobody: the
 * membership the session resolved counts too (#193), since a role persona names a role, not an account.
 */
export function usePdfScope(invoiceId: string): string {
  const { persona } = usePersona();
  const { session } = useSession();
  return [persona.kind, persona.clinicId, persona.memberId, session?.membershipId, invoiceId].join(
    ":",
  );
}

/**
 * One wait per scope (ADR-0044: stop on invoice, persona, clinic or session change, and on
 * unmount). It is swapped on the very render that sees a new scope, so the old wait's timer is
 * stopped before any later click or answer can reach it.
 */
export function usePdfWait(scope: string): {
  wait: Wait;
  /** Whether a wait is still the page's: the current one, and not ended. */
  owns: (wait: Wait) => boolean;
} {
  const held = useRef<{ scope: string; wait: Wait } | null>(null);
  if (held.current === null || held.current.scope !== scope) {
    held.current?.wait.end();
    held.current = { scope, wait: startWait() };
  }
  const current = held.current;
  useEffect(() => () => current.wait.end(), [current]);
  // Judged against the wait itself, not against the scope string: after a remount the same scope
  // has a different wait, and the old one's late answers are still nobody's.
  return {
    wait: current.wait,
    owns: (wait) => !wait.done && current.wait === wait,
  };
}
