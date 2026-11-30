import { describe, expect, it, vi } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { createSupplierProcurementDrafts } from "./supplier-procurement-drafts";

const now=new Date("2026-11-30T12:00:00.000Z"),mfa=new Date(now.getTime()-60000);
function setup(status="PAID"){
 const tx={
  staffSession:{findUnique:vi.fn().mockResolvedValue({staffUserId:"staff1",mfaVerifiedAt:mfa,expiresAt:new Date(now.getTime()+60000),revokedAt:null})},
  staffUser:{findUnique:vi.fn().mockResolvedValue({id:"staff1",status:"ACTIVE",role:"PROCUREMENT",mfaEnforced:true,mfaCredential:{verifiedAt:new Date(now.getTime()-86400000),enabledAt:new Date(now.getTime()-86400000)}})},
  customerOrder:{findUnique:vi.fn().mockResolvedValue({id:"order1",orderNumber:"JFO-1",status,currency:"KES",lines:[
   {id:"line1",productId:"prod1",quantity:new Prisma.Decimal("5"),fulfilmentMode:"SUPPLIER_DIRECT",product:{status:"ACTIVE",requiresColdChain:false}},
   {id:"line2",productId:"prod2",quantity:new Prisma.Decimal("2"),fulfilmentMode:"JATA_STOCK",product:{status:"ACTIVE",requiresColdChain:false}},
  ]})},
  supplierProduct:{findMany:vi.fn().mockResolvedValue([{id:"offer1",supplierId:"sup1",productId:"prod1",unitCost:new Prisma.Decimal("120.00"),currency:"KES",minimumOrderQty:new Prisma.Decimal("1"),availableQuantity:new Prisma.Decimal("10"),capacityQuantity:new Prisma.Decimal("20"),coldChainCapable:false,lastAvailabilityConfirmedAt:new Date(now.getTime()-60000),priceValidUntil:new Date(now.getTime()+3600000)}])},
  purchaseOrder:{findMany:vi.fn().mockResolvedValue([]),create:vi.fn().mockResolvedValue({id:"po1",supplierId:"sup1",total:new Prisma.Decimal("600"),lines:[{id:"pol1"}]})},
  auditEvent:{create:vi.fn()},
 };
 const db={$transaction:vi.fn(async(fn:(client:typeof tx)=>Promise<unknown>)=>fn(tx))};return{db,tx};
}
const base={customerOrderId:"order1",planKey:"PLAN-2026-001",assignments:[{orderLineId:"line1",supplierId:"sup1"}],
 actorStaffUserId:"staff1",staffSessionId:"session1",mfaVerifiedAt:mfa,now};
describe("supplier procurement drafts",()=>{
 it("creates an unapproved supplier PO linked to paid customer order lines",async()=>{
  const{db,tx}=setup();
  await expect(createSupplierProcurementDrafts(db as never,base)).resolves.toEqual({
   purchaseOrders:[{id:"po1",supplierId:"sup1",lineCount:1,totalKes:"600"}],reused:false});
  expect(tx.purchaseOrder.create).toHaveBeenCalledWith(expect.objectContaining({data:expect.objectContaining({
   status:"DRAFT",customerOrderId:"order1",lines:{create:[expect.objectContaining({customerOrderLineId:"line1",supplierProductId:"offer1"})]}})}));
  expect(tx.auditEvent.create).toHaveBeenCalledOnce();
 });
 it("does not create procurement before verified payment",async()=>{
  const{db,tx}=setup("CONFIRMED");
  await expect(createSupplierProcurementDrafts(db as never,base)).rejects.toThrow();
  expect(tx.purchaseOrder.create).not.toHaveBeenCalled();
 });
 it("requires every supplier-fulfilled line to be assigned",async()=>{
  const{db,tx}=setup();
  await expect(createSupplierProcurementDrafts(db as never,{...base,assignments:[]})).rejects.toThrow();
  expect(tx.purchaseOrder.create).not.toHaveBeenCalled();
 });
 it("rejects a stale or future-dated supplier availability confirmation",async()=>{
  for (const lastAvailabilityConfirmedAt of [new Date(now.getTime()-25*3600000), new Date(now.getTime()+1)]) {
   const{db,tx}=setup();
   tx.supplierProduct.findMany.mockResolvedValue([{id:"offer1",supplierId:"sup1",productId:"prod1",unitCost:new Prisma.Decimal("120"),currency:"KES",
    minimumOrderQty:new Prisma.Decimal("1"),availableQuantity:new Prisma.Decimal("10"),capacityQuantity:null,coldChainCapable:true,
    lastAvailabilityConfirmedAt,priceValidUntil:null}]);
   await expect(createSupplierProcurementDrafts(db as never,base)).rejects.toThrow();
   expect(tx.purchaseOrder.create).not.toHaveBeenCalled();
  }
 });
});
