import { describe, expect, it, vi } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { recordStockDecrease } from "./stock-adjustments";
import { lockStaffAuthorization, assertStaffAuthorizationFresh } from "./staff-authorization-transaction";
vi.mock("./staff-authorization-transaction", () => ({ lockStaffAuthorization: vi.fn(), assertStaffAuthorizationFresh: vi.fn() }));
const now=new Date("2026-11-30T12:00:00.000Z"),mfa=new Date(now.getTime()-60000);
const authorization={sessionToken:"valid",sessionId:"session1",staffUserId:"staff1",staffVersion:0};
function setup(){vi.mocked(lockStaffAuthorization).mockResolvedValue({staffUserId:"staff1",checkedAt:now} as never);
 vi.mocked(assertStaffAuthorizationFresh).mockResolvedValue(now); const tx={
 $queryRaw:vi.fn().mockResolvedValue([{id:"lot1"}]),stockReservation:{findMany:vi.fn().mockResolvedValue([{
  id:"reservation1",quantity:new Prisma.Decimal(2),locationId:"loc1",tenantId:"tenant1",buyerId:"buyer1",principalId:"principal1",
  tenant:{buyerId:"buyer1"},orderLine:{productId:"product1",fulfilmentMode:"JATA_STOCK",order:{buyerId:"buyer1"}},expiresAt:new Date(now.getTime()+60000),
 }])},
 staffSession:{findUnique:vi.fn().mockResolvedValue({staffUserId:"staff1",mfaVerifiedAt:mfa,expiresAt:new Date(now.getTime()+60000),revokedAt:null})},
 staffUser:{findUnique:vi.fn().mockResolvedValue({id:"staff1",status:"ACTIVE",role:"PROCUREMENT",mfaEnforced:true,mfaCredential:{verifiedAt:new Date(now.getTime()-86400000),enabledAt:new Date(now.getTime()-86400000)}})},
 stockLot:{findUnique:vi.fn().mockResolvedValueOnce({id:"lot1",productId:"product1",locationId:"loc1",status:"AVAILABLE",stockOwnerType:"JATA",quantityReceived:new Prisma.Decimal("12"),quantityAvailable:new Prisma.Decimal("10"),quantityReserved:new Prisma.Decimal("2")}).mockResolvedValueOnce({quantityAvailable:new Prisma.Decimal("7.5")}),updateMany:vi.fn().mockResolvedValue({count:1})},
 stockMovement:{create:vi.fn()},auditEvent:{create:vi.fn()}};
 const db={$transaction:vi.fn(async(fn:(client:typeof tx)=>Promise<unknown>)=>fn(tx))};return{db,tx};}
describe("stock decrease adjustment",()=>{
 it("decreases available stock and audits the evidence",async()=>{const{db,tx}=setup();
 await expect(recordStockDecrease(db as never,{lotId:"lot1",quantityMilli:2500,reason:"Damaged units",evidenceReference:"QA-DAMAGE-1",authorization}))
 .resolves.toEqual({lotId:"lot1",quantityRemainingMilli:7500});
 expect(tx.stockMovement.create).toHaveBeenCalledOnce();expect(tx.auditEvent.create).toHaveBeenCalledOnce();});
 it("rejects non-positive adjustment",async()=>{const{db,tx}=setup();
 await expect(recordStockDecrease(db as never,{lotId:"lot1",quantityMilli:-1000,reason:"Correction",evidenceReference:"REF",authorization})).rejects.toThrow();
 expect(tx.stockLot.updateMany).not.toHaveBeenCalled();});
 it("blocks an unscoped reservation rather than decreasing a corrupted ledger",async()=>{const{db,tx}=setup();
 const rows=await tx.stockReservation.findMany();
 tx.stockReservation.findMany.mockResolvedValue([{...rows[0],buyerId:null}]);
 await expect(recordStockDecrease(db as never,{lotId:"lot1",quantityMilli:1000,reason:"Damage",evidenceReference:"REF",authorization})).rejects.toThrow("ledger does not reconcile");
 expect(tx.stockLot.updateMany).not.toHaveBeenCalled();expect(tx.auditEvent.create).not.toHaveBeenCalled();});
});
