/**
 * Strict, provider-neutral shapes for an assistant's proposed tool calls.
 * Parsing a call is not authentication or authorization. A trusted server
 * must derive a principal and enforce scope again for every operation.
 *
 * Confirmation, payment verification, discounts, tenant selection and role
 * assignment are deliberately not assistant tools. In particular, a model
 * response cannot stand in for an authenticated customer's explicit consent.
 */
export type CommerceAssistantTool =
  | { name: "search_products"; arguments: { query: string } }
  | { name: "compare_products"; arguments: { productIds: string[] } }
  | { name: "read_cart"; arguments: Record<string, never> }
  | { name: "set_cart_item"; arguments: { productId: string; quantity: number; expectedVersion: number } }
  | { name: "prepare_checkout"; arguments: { expectedVersion: number } }
  | { name: "lookup_order"; arguments: { orderId: string } }
  | { name: "request_human"; arguments: { reason: "QUESTION" | "COMPLAINT" | "OTHER" } };

const ID = /^[A-Za-z0-9_-]{1,128}$/;
function object(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
function keys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === expected.length && [...expected].sort().every((key, index) => key === actual[index]);
}
function id(value: unknown): value is string { return typeof value === "string" && ID.test(value); }
function version(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 2_147_483_647;
}

/** Returns null for malformed, extra, privileged or unsupported calls. */
export function parseCommerceAssistantTool(value: unknown): CommerceAssistantTool | null {
  try {
    if (!object(value) || !keys(value, ["name", "arguments"]) || typeof value.name !== "string" || !object(value.arguments)) return null;
    const a = value.arguments;
    switch (value.name) {
      case "search_products": {
        if (!keys(a, ["query"]) || typeof a.query !== "string") return null;
        const query = a.query.trim();
        if (!query || query.length > 100 || /[\u0000-\u001f\u007f]/.test(query)) return null;
        return { name: value.name, arguments: { query } };
      }
      case "compare_products": {
        if (!keys(a, ["productIds"]) || !Array.isArray(a.productIds) || a.productIds.length < 2 || a.productIds.length > 4 ||
            !a.productIds.every(id) || new Set(a.productIds).size !== a.productIds.length) return null;
        return { name: value.name, arguments: { productIds: [...a.productIds] } };
      }
      case "read_cart":
        return keys(a, []) ? { name: value.name, arguments: {} } : null;
      case "set_cart_item":
        if (!keys(a, ["productId", "quantity", "expectedVersion"]) || !id(a.productId) ||
            !Number.isSafeInteger(a.quantity) || (a.quantity as number) < 0 || (a.quantity as number) > 1000 || !version(a.expectedVersion)) return null;
        return { name: value.name, arguments: { productId: a.productId, quantity: a.quantity as number, expectedVersion: a.expectedVersion } };
      case "prepare_checkout":
        return keys(a, ["expectedVersion"]) && version(a.expectedVersion)
          ? { name: value.name, arguments: { expectedVersion: a.expectedVersion } } : null;
      case "lookup_order":
        return keys(a, ["orderId"]) && id(a.orderId) ? { name: value.name, arguments: { orderId: a.orderId } } : null;
      case "request_human":
        return keys(a, ["reason"]) && (a.reason === "QUESTION" || a.reason === "COMPLAINT" || a.reason === "OTHER")
          ? { name: value.name, arguments: { reason: a.reason } } : null;
      default:
        return null;
    }
  } catch {
    // For example, an untrusted object with throwing getters or a hostile proxy.
    return null;
  }
}
