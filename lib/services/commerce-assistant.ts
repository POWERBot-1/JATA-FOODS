/**
 * Fail-closed application boundary for a future commerce assistant.
 *
 * The existing public catalogue and stock tables have no app-wide tenant
 * entitlement, and there is no authenticated customer principal. Therefore no
 * proposal, including a catalogue read, is authorized here. Do not fall back
 * to the anonymous catalogue, a buyer contact, or any disposable test adapter.
 * A future implementation needs trusted authentication, tenant/capability
 * checks, reauthorization, auditing and reviewed backing services. No route or
 * provider invokes this boundary today.
 */
export class CommerceAssistantUnavailableError extends Error {
  constructor() { super("Commerce assistant is not available"); this.name = "CommerceAssistantUnavailableError"; }
}

export async function executeCommerceAssistantTool(): Promise<never> {
  throw new CommerceAssistantUnavailableError();
}
