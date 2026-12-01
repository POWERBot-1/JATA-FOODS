import { describe, expect, it, vi } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { releaseQuarantinedStock } from "./stock-quality-release";
import { lockStaffAuthorization, assertStaffAuthorizationFresh } from "./staff-authorization-transaction";
vi.mock("./staff-authorization-transaction", () => ({ lockStaffAuthorization: vi.fn(), assertStaffAuthorizationFresh: vi.fn() }));

const now = new Date("2026-11-30T12:00:00.000Z"), mfa = new Date(now.getTime()-60_000);
function setup(role: "OWNER" | "PROCUREMENT" | "SUPPORT" = "PROCUREMENT") {
 vi.mocked(lockStaffAuthorization).mockImplementation(async () => { if (role === "SUPPORT") throw new Error("denied"); return { staffUserId: "staff1", checkedAt: now, role } as never; });
 vi.mocked(assertStaffAuthorizationFresh).mockResolvedValue(now);
 const tx = {
  $queryRaw: vi.fn().mockResolvedValue([{id:"lot1"}]),
  staffSession:{findUnique:vi.fn().mockResolvedValue({staffUserId:"staff1",mfaVerifiedAt:mfa,expiresAt:new Date(now.getTime()+60000),revokedAt:null})},
  staffUser:{findUnique:vi.fn().mockResolvedValue({id:"staff1",status:"ACTIVE",role,mfaEnforced:true,mfaCredential:{verifiedAt:new Date(now.getTime()-86400000),enabledAt:new Date(now.getTime()-86400000)}})},
  stockLot:{findUnique:vi.fn().mockResolvedValue({id:"lot1",productId:"product1",supplierId:"sup1",lotCode:"lot-code",stockOwnerType:"SUPPLIER",ownerSupplierId:"sup1",status:"QUARANTINE",
   quantityReceived:new Prisma.Decimal("10"),quantityAvailable:new Prisma.Decimal("0"),quantityReserved:new Prisma.Decimal("0"),expiryAt:new Date(now.getTime()+86400000),
   qualityReleasedAt:null,qualityReleasedByStaffUserId:null,qualityReleaseReference:null,
   temperatureC:new Prisma.Decimal("4"),locationId:"loc1",location:{isActive:true,custodianSupplierId:"sup1",locationType:"SUPPLIER_WAREHOUSE"},
   product:{status:"ACTIVE",requiresColdChain:true}}),updateMany:vi.fn().mockResolvedValue({count:1})},
  stockMovement:{findMany:vi.fn().mockResolvedValue([{type:"RECEIPT",quantity:new Prisma.Decimal("10"),locationId:"loc1",reference:"receipt1"}])},
  stockReservation:{findFirst:vi.fn().mockResolvedValue(null)},
  supplierStockReceipt:{findUnique:vi.fn().mockResolvedValue({status:"ACCEPTED",supplierId:"sup1",productId:"product1",locationId:"loc1",lotCode:"lot-code",quantityMilli:10000n,
   purchaseOrderLineId:null,expiryAt:new Date(now.getTime()+86400000),temperatureMilliC:4000,reviewedAt:new Date(now.getTime()-1000),reviewedByStaffUserId:"staff1",reviewReference:"review1"})},
  supplier:{findUnique:vi.fn().mockResolvedValue({id:"sup1",status:"APPROVED",foodSafetyVerified:true,foodSafetyValidUntil:new Date(now.getTime()+86400000)})},
  auditEvent:{findFirst:vi.fn().mockResolvedValue(null),findMany:vi.fn().mockResolvedValue([{actorId:"staff1",metadata:{stockLotId:"lot1"}}]),create:vi.fn()},
 };
 const db={$transaction:vi.fn(async(fn:(client:typeof tx)=>Promise<unknown>)=>fn(tx))}; return {db,tx};
}
const base={lotId:"lot1",authorization:{sessionToken:"valid",sessionId:"session1",staffUserId:"staff1",staffVersion:0},
 qualityReference:"QA-1",inspectionNotes:"Visual, temperature and packaging checks passed"};
describe("stock quality release",()=>{
 it("releases eligible supplier stock only after independent inspection",async()=>{
  const {db,tx}=setup();
  await expect(releaseQuarantinedStock(db as never,base)).resolves.toEqual({lotId:"lot1",releasedQuantityMilli:10000,status:"AVAILABLE"});
  expect(tx.stockLot.updateMany).toHaveBeenCalledWith(expect.objectContaining({where:{id:"lot1",status:"QUARANTINE",quantityReserved:0}}));
  expect(tx.auditEvent.create).toHaveBeenCalledOnce();
 });
 it("keeps unrelated JATA receipt references eligible",async()=>{
  const {db,tx}=setup();
  const lot=await tx.stockLot.findUnique();
  tx.stockLot.findUnique.mockResolvedValue({...lot,stockOwnerType:"JATA",ownerSupplierId:null,
   location:{...lot.location,custodianSupplierId:null}});
  tx.supplierStockReceipt.findUnique.mockResolvedValue(null as never);
  await expect(releaseQuarantinedStock(db as never,base)).resolves.toMatchObject({status:"AVAILABLE"});
 });
 it("does not accept an unlinked supplier receipt as evidence of JATA ownership",async()=>{
  const {db,tx}=setup();
  const lot=await tx.stockLot.findUnique();
  tx.stockLot.findUnique.mockResolvedValue({...lot,stockOwnerType:"JATA",ownerSupplierId:null,
   location:{...lot.location,custodianSupplierId:null}});
  await expect(releaseQuarantinedStock(db as never,base)).rejects.toThrow("does not verify transfer to JATA ownership");
  expect(tx.stockLot.updateMany).not.toHaveBeenCalled();
 });
 it("denies staff without quality authority",async()=>{
  const {db,tx}=setup("SUPPORT");
  await expect(releaseQuarantinedStock(db as never,base)).rejects.toThrow();
  expect(tx.stockLot.updateMany).not.toHaveBeenCalled();
 });
 it("denies expired lots",async()=>{
  const {db,tx}=setup();
  const lot=await tx.stockLot.findUnique();
  tx.stockLot.findUnique.mockResolvedValue({...lot,expiryAt:new Date(now.getTime()-1000)});
  await expect(releaseQuarantinedStock(db as never,base)).rejects.toThrow();
  expect(tx.stockLot.updateMany).not.toHaveBeenCalled();
 });
 it("rejects supplier stock in another supplier's purported partner hub",async()=>{
  const {db,tx}=setup();
  const lot=await tx.stockLot.findUnique();
  tx.stockLot.findUnique.mockResolvedValue({...lot,location:{...lot.location,locationType:"PARTNER_HUB",custodianSupplierId:"other"}});
  await expect(releaseQuarantinedStock(db as never,base)).rejects.toThrow("custody");
  expect(tx.stockLot.updateMany).not.toHaveBeenCalled();
 });
 it("rejects a receipt or acceptance audit that does not match the lot before exposing inventory",async()=>{
  const {db,tx}=setup();
  const receipt=await tx.supplierStockReceipt.findUnique();
  tx.supplierStockReceipt.findUnique.mockResolvedValue({...receipt,quantityMilli:9000n});
  await expect(releaseQuarantinedStock(db as never,base)).rejects.toThrow("does not match");
  tx.supplierStockReceipt.findUnique.mockResolvedValue({...receipt,temperatureMilliC:5000});
  await expect(releaseQuarantinedStock(db as never,base)).rejects.toThrow("does not match");
  tx.supplierStockReceipt.findUnique.mockResolvedValue({...receipt,reviewedByStaffUserId:" "});
  await expect(releaseQuarantinedStock(db as never,base)).rejects.toThrow("does not match");
  tx.supplierStockReceipt.findUnique.mockResolvedValue(receipt);
  tx.auditEvent.findMany.mockResolvedValue([{actorId:"staff1",metadata:{stockLotId:"another-lot"}}]);
  await expect(releaseQuarantinedStock(db as never,base)).rejects.toThrow("audit does not match");
  expect(tx.stockLot.updateMany).not.toHaveBeenCalled();
 });
 it("never recreates the original balance when receipt history is missing or already used",async()=>{
  const {db,tx}=setup();
  tx.stockReservation.findFirst.mockResolvedValue({id:"old-reservation"});
  await expect(releaseQuarantinedStock(db as never,base)).rejects.toThrow("receipt history");
  tx.stockReservation.findFirst.mockResolvedValue(null);
  tx.auditEvent.findFirst.mockResolvedValue({id:"prior-quality-release"});
  await expect(releaseQuarantinedStock(db as never,base)).rejects.toThrow("receipt history");
  tx.auditEvent.findFirst.mockResolvedValue(null);
  tx.stockMovement.findMany.mockResolvedValue([]);
  await expect(releaseQuarantinedStock(db as never,base)).rejects.toThrow("receipt history");
  tx.stockMovement.findMany.mockResolvedValue([{type:"ADJUSTMENT",quantity:new Prisma.Decimal("10"),locationId:"loc1",reference:"damage"}]);
  await expect(releaseQuarantinedStock(db as never,base)).rejects.toThrow("receipt history");
  expect(tx.stockLot.updateMany).not.toHaveBeenCalled();expect(tx.auditEvent.create).not.toHaveBeenCalled();
 });
});
