import { describe, expect, it, vi } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { recordStockDecrease } from "./stock-adjustments";
const now=new Date("2026-11-30T12:00:00.000Z"),mfa=new Date(now.getTime()-60000);
function setup(){const tx={
 staffSession:{findUnique:vi.fn().mockResolvedValue({staffUserId:"staff1",mfaVerifiedAt:mfa,expiresAt:new Date(now.getTime()+60000),revokedAt:null})},
 staffUser:{findUnique:vi.fn().mockResolvedValue({id:"staff1",status:"ACTIVE",role:"PROCUREMENT",mfaEnforced:true,mfaCredential:{verifiedAt:new Date(now.getTime()-86400000),enabledAt:new Date(now.getTime()-86400000)}})},
 stockLot:{findUnique:vi.fn().mockResolvedValueOnce({id:"lot1",locationId:"loc1",status:"AVAILABLE",stockOwnerType:"SUPPLIER",quantityAvailable:new Prisma.Decimal("10"),quantityReserved:new Prisma.Decimal("2")}).mockResolvedValueOnce({quantityAvailable:new Prisma.Decimal("7.5")}),updateMany:vi.fn().mockResolvedValue({count:1})},
 stockMovement:{create:vi.fn()},auditEvent:{create:vi.fn()}};
 const db={$transaction:vi.fn(async(fn:(client:typeof tx)=>Promise<unknown>)=>fn(tx))};return{db,tx};}
describe("stock decrease adjustment",()=>{
 it("decreases available stock and audits the evidence",async()=>{const{db,tx}=setup();
 await expect(recordStockDecrease(db as never,{lotId:"lot1",quantityMilli:2500,reason:"Damaged units",evidenceReference:"QA-DAMAGE-1",actorStaffUserId:"staff1",staffSessionId:"session1",mfaVerifiedAt:mfa,now}))
 .resolves.toEqual({lotId:"lot1",quantityRemainingMilli:7500});
 expect(tx.stockMovement.create).toHaveBeenCalledOnce();expect(tx.auditEvent.create).toHaveBeenCalledOnce();});
 it("rejects non-positive adjustment",async()=>{const{db,tx}=setup();
 await expect(recordStockDecrease(db as never,{lotId:"lot1",quantityMilli:-1000,reason:"Correction",evidenceReference:"REF",actorStaffUserId:"staff1",staffSessionId:"session1",mfaVerifiedAt:mfa,now})).rejects.toThrow();
 expect(tx.stockLot.updateMany).not.toHaveBeenCalled();});
});
