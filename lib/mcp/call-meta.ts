/**
 * What one connector call touched: the ad account and the kind of change.
 * Only a 10-digit account id and a short label are kept, never arguments or
 * results, so the dashboard can analyse without storing customer content.
 */

export type CallMeta = {
  customerId: string | null;
  actionType: string | null;
  recommendationId: string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function tenDigits(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const digits = String(value).replace(/\D/g, '');
  return digits.length === 10 ? digits : null;
}

function label(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.trim().replace(/[^\w.:-]/g, '_').slice(0, 60);
  return clean || null;
}

export function callMeta(args: unknown, payload: unknown): CallMeta {
  const a = asRecord(args);
  const p = asRecord(payload);
  const rec = [a.recommendation_id, p.recommendation_id].find((v) => typeof v === 'string' && UUID.test(v)) as string | undefined;
  return {
    customerId: tenDigits(a.customer_id) ?? tenDigits(p.customer_id) ?? tenDigits(p.selected_customer_id),
    actionType: label(p.operation) ?? label(a.operation) ?? label(a.kind),
    recommendationId: rec ?? null,
  };
}
