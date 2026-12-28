/**
 * The pure expiry math moved to `shared/api/subscription-expiry.ts` so the mock adapter imports the
 * same module without crossing into `http/`; the adapter's tests keep their established import path.
 */
export * from "../subscription-expiry";
