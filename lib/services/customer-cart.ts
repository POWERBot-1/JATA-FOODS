/**
 * Application boundary intentionally unavailable: there is no authenticated
 * customer principal or production tenant-scoped inventory implementation.
 * Never substitute synthetic fixture sessions or the disposable cart service.
 * There are deliberately no routes, environment switches or injected adapters.
 */
export class CustomerCartUnavailableError extends Error {
  constructor() { super("Customer cart is not available"); this.name = "CustomerCartUnavailableError"; }
}
export async function readCustomerCart(): Promise<never> { throw new CustomerCartUnavailableError(); }
export async function changeCustomerCart(): Promise<never> { throw new CustomerCartUnavailableError(); }
