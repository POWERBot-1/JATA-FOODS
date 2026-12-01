/** No live delivery-provider traffic is authorized by this switch. */
export function isDeliverySandboxApiEnabled(): boolean {
  return ["development", "test"].includes(process.env.NODE_ENV ?? "") && process.env.ENABLE_DELIVERY_SANDBOX_API === "true" &&
    ["development", "test", "staging"].includes(process.env.JATA_FOODS_ENV ?? "") &&
    process.env.DELIVERY_PROVIDER === "mock";
}
