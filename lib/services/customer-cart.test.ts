import { expect, it } from "vitest";
import { changeCustomerCart, CustomerCartUnavailableError, readCustomerCart } from "./customer-cart";
it("never opens the customer-cart boundary while buyer authentication and inventory are absent", async () => {
  await expect(readCustomerCart()).rejects.toBeInstanceOf(CustomerCartUnavailableError);
  await expect(changeCustomerCart()).rejects.toBeInstanceOf(CustomerCartUnavailableError);
});
