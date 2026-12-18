import type Stripe from "stripe";

/**
 * Stripe API 2025-03+ removed the top-level `invoice.subscription` string —
 * the link now lives at `invoice.parent.subscription_details.subscription`.
 * Events arrive in whatever API version the endpoint pins, so read both
 * shapes; a null here on a subscription invoice silently skips giving
 * recording AND SaaS past_due handling.
 */
export function invoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  const legacy = (invoice as { subscription?: unknown }).subscription;
  if (typeof legacy === "string") return legacy;
  const parent = (invoice as { parent?: { subscription_details?: { subscription?: unknown } | null } | null }).parent;
  const nested = parent?.subscription_details?.subscription;
  return typeof nested === "string" ? nested : null;
}

type WithDetails = { metadata?: Record<string, string> | null } | null | undefined;

/** Whether the invoice is for a recurring gift, going by the label our
 *  checkout puts on the subscription. Null when the event doesn't say. */
export function isGivingInvoice(invoice: Stripe.Invoice): boolean | null {
  const legacy = (invoice as { subscription_details?: WithDetails }).subscription_details;
  const parent = (invoice as { parent?: { subscription_details?: WithDetails } | null }).parent?.subscription_details;
  const metadata = legacy?.metadata ?? parent?.metadata;
  return metadata ? metadata.paymentType === "giving-recurring" : null;
}
