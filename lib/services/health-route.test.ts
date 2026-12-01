import { expect, it } from "vitest";
import { GET } from "../../app/api/health/route";

it("reports process liveness only and never claims provider or database readiness", async () => {
  const response = await GET();
  expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ status: "ok", scope: "process-only" });
});
