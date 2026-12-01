import { describe, expect, it } from "vitest";
import { approveBuyerMembership, authenticateBuyerIdentity, BuyerIdentityUnavailableError, recoverBuyerIdentity, registerBuyerIdentity,
  resolveBuyerIdentity, revokeBuyerIdentity, revokeBuyerMembership, suspendBuyerIdentity, suspendBuyerMembership } from "./buyer-identity";
import { changeCustomerCart, CustomerCartUnavailableError, readCustomerCart } from "./customer-cart";
describe("unconfigured buyer identity boundary", () => {
  it("denies every lifecycle operation without a provider or activation flag", async () => {
    for (const fn of [resolveBuyerIdentity, authenticateBuyerIdentity, registerBuyerIdentity, approveBuyerMembership, suspendBuyerMembership, revokeBuyerMembership, suspendBuyerIdentity, revokeBuyerIdentity, recoverBuyerIdentity]) {
      await expect(Reflect.apply(fn, null, [{ principalId: "buyer:forged", authenticated: true }])).rejects.toBeInstanceOf(BuyerIdentityUnavailableError);
    }
  });
  it("cannot activate the customer cart", async () => {
    await expect(readCustomerCart()).rejects.toBeInstanceOf(CustomerCartUnavailableError);
    await expect(changeCustomerCart()).rejects.toBeInstanceOf(CustomerCartUnavailableError);
  });
});
