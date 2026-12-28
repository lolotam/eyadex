import { useCallback, useMemo, useRef } from "react";
import type { RefundSource } from "./refund-form";

/** The slot a refund key is held under: the invoice plus the receipt it refunds, or its credit. */
export function refundSlot(invoiceId: string, source: RefundSource): string {
  return `${invoiceId}:${source.kind === "payment" ? source.paymentId : "credit"}`;
}

/**
 * The refund keys held in memory: per slot, one key for each request whose outcome is not confirmed,
 * kept under that request's exact fingerprint.
 */
export type RefundKeyStore = Map<string, Map<string, string>>;

/**
 * The key for a refund request. A refund lowers the invoice's paid amount, so unlike payments the key is
 * never bound to it: after an unclear failure that was in fact recorded, the same values must replay the
 * first answer instead of recording a second refund. A request keeps its key while other values are sent
 * from the same slot, since that never confirms its outcome, so returning to its values replays its
 * answer too.
 */
export function refundKeyOf(
  store: RefundKeyStore,
  slot: string,
  request: unknown,
  make: () => string,
): string {
  const fingerprint = JSON.stringify(request);
  const held = store.get(slot) ?? new Map<string, string>();
  store.set(slot, held);
  const key = held.get(fingerprint);
  if (key !== undefined) return key;
  const minted = make();
  held.set(fingerprint, minted);
  return minted;
}

/** Releases the key of one confirmed refund request; the other keys of its slot stay held. */
export function dropRefundKey(store: RefundKeyStore, slot: string, request: unknown): void {
  store.get(slot)?.delete(JSON.stringify(request));
}

/**
 * Refund keys held in a ref above the dialog: a key is dropped only on the confirmed success of its own
 * request, and the success of another request from the same source leaves it held.
 */
export function useRefundKeys() {
  const store = useRef<RefundKeyStore>(new Map());
  const keyOf = useCallback(
    (invoiceId: string, source: RefundSource, request: unknown) =>
      refundKeyOf(store.current, refundSlot(invoiceId, source), request, () => crypto.randomUUID()),
    [],
  );
  const drop = useCallback((invoiceId: string, source: RefundSource, request: unknown) => {
    dropRefundKey(store.current, refundSlot(invoiceId, source), request);
  }, []);
  return useMemo(() => ({ keyOf, drop }), [keyOf, drop]);
}
