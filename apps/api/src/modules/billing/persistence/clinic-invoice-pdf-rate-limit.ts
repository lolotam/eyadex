import { ServiceUnavailableError } from "../../../shared/errors.ts";
// identity/index.ts is the one identity import a module other than identity may make (§2.2).
import type { AuthRateLimit } from "../../identity/index.ts";
import { invoicePdfStatusLimitRules } from "../domain/invoice-pdf-rate-limit.ts";
import type { InvoicePdfRateLimit } from "../ports/invoice-pdf-rate-limit.ts";

/**
 * Counts the invoice PDF polls on the clinic limiter the authenticated routes already share (ADR-0005),
 * so the limits hold across replicas. The store keeps the HMAC of each value only.
 */
export class ClinicInvoicePdfRateLimit implements InvoicePdfRateLimit {
  constructor(private readonly limiter: AuthRateLimit["limiter"]) {}

  async charge(ids: {
    readonly clinicId: string;
    readonly userId: string;
  }): Promise<number | null> {
    try {
      const decision = await this.limiter.check("clinic", invoicePdfStatusLimitRules(ids));
      return decision.allowed ? null : decision.retryAfterSeconds;
    } catch {
      // Redis down fails closed with an unmarked 503. The store's own error can name a host: it is
      // neither chained nor logged.
      throw new ServiceUnavailableError();
    }
  }
}
