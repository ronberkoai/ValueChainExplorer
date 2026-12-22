// The latest stored close. Prices are in dollars for every listing, also for companies that report in another currency.
import type { CompanyView } from "./api";

export type Close = { price: number; day: string };

export function latestClose(c: CompanyView): Close | null {
  if (!c.history.market_cap?.length) return null; // nothing to pair it with, or a preferred share's price
  const h = c.history.price;
  const last = h?.[h.length - 1];
  return last?.value != null ? { price: last.value, day: last.period } : null;
}

/** The close a valuation can be compared with: the model values a share in the reporting currency, so dollars only. */
export function valuationClose(c: CompanyView): Close | null {
  const unit = c.metrics.revenue?.unit;
  return unit && unit !== "USD" ? null : latestClose(c);
}
