import { describe, expect, it, vi } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { releaseQuarantinedStock } from "./stock-quality-release";

const now = new Date("2026-11-30T12:00:00.000Z"), mfa = new Date(now.getTime()-60_000);
function setup(role: "OWNER" | "PROCUREMENT" | "SUPPORT" = "PROCUREMENT") {
 const tx = {
  staffSession:{findUnique:vi.fn().mockResolvedValue({staffUserId:"staff1",mfaVerifiedAt:mfa,expiresAt:new Date(now.getTime()+60000),revokedAt:null})},
  staffUser:{findUnique:vi.fn().mockResolvedValue({id:"staff1",status:"ACTIVE",role,mfaEnforced:true,mfaCredential:{verifiedAt:new Date(now.getTime()-86400000),enabledAt:new Date(now.getTime()-86400000)}})},
  stockLot:{findUnique:vi.fn().mockResolvedValue({id:"lot1",stockOwnerType:"SUPPLIER",ownerSupplierId:"sup1",status:"QUARANTINE",
   quantityReceived:new Prisma.Decimal("10"),quantityReserved:new Prisma.Decimal("0"),expiryAt:new Date(now.getTime()+86400000),
   temperatureC:new Prisma.Decimal("4"),locationId:"loc1",location:{isActive:true,custodianSupplierId:"sup1",locationType:"SUPPLIER_WAREHOUSE"},
   product:{status:"ACTIVE",requiresColdChain:true}}),updateMany:vi.fn().mockResolvedValue({count:1})},
  supplier:{findUnique:vi.fn().mockResolvedValue({id:"sup1",status:"APPROVED",foodSafetyVerified:true,foodSafetyValidUntil:new Date(now.getTime()+86400000)})},
  auditEvent:{create:vi.fn()},
 };
 const db={$transaction:vi.fn(async(fn:(client:typeof tx)=>Promise<unknown>)=>fn(tx))}; return {db,tx};
}
const base={lotId:"lot1",actorStaffUserId:"staff1",staffSessionId:"session1",mfaVerifiedAt:mfa,
 qualityReference:"QA-1",inspectionNotes:"Visual, temperature and packaging checks passed",now};
describe("stock quality release",()=>{
 it("releases eligible supplier stock only after independent inspection",async()=>{
  const {db,tx}=setup();
  await expect(releaseQuarantinedStock(db as never,base)).resolves.toEqual({lotId:"lot1",releasedQuantityMilli:10000,status:"AVAILABLE"});
  expect(tx.stockLot.updateMany).toHaveBeenCalledWith(expect.objectContaining({where:{id:"lot1",status:"QUARANTINE",quantityReserved:0}}));
  expect(tx.auditEvent.create).toHaveBeenCalledOnce();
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
});
