import { describe, expect, it, vi } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { reserveSupplierOrJataStock, releaseStockReservation } from "./stock-reservations";
const now=new Date("2026-11-30T12:00:00.000Z");
function setup(){const tx={
 stockReservation:{findUnique:vi.fn().mockResolvedValue(null),create:vi.fn().mockResolvedValue({id:"res1"}),update:vi.fn()},
 stockLot:{findUnique:vi.fn().mockResolvedValue({id:"lot1",locationId:"loc1",status:"AVAILABLE",stockOwnerType:"SUPPLIER",quantityAvailable:new Prisma.Decimal("5"),quantityReserved:new Prisma.Decimal("0"),expiryAt:new Date(now.getTime()+86400000)}),
 updateMany:vi.fn().mockResolvedValue({count:1}),update:vi.fn()},
 stockMovement:{create:vi.fn()}};
 const db={$transaction:vi.fn(async(fn:(client:typeof tx)=>Promise<unknown>)=>fn(tx))};return{db,tx};}
describe("stock reservation",()=>{
 it("reserves with idempotency and records movement",async()=>{const{db,tx}=setup();
 const input={lotId:"lot1",quantityMilli:2000,idempotencyKey:"checkout-1",expiresAt:new Date(now.getTime()+600000),now};
 await expect(reserveSupplierOrJataStock(db as never,input)).resolves.toEqual({reservationId:"res1",status:"ACTIVE",quantityMilli:2000});
 expect(tx.stockLot.updateMany).toHaveBeenCalledOnce();expect(tx.stockReservation.create).toHaveBeenCalledOnce();expect(tx.stockMovement.create).toHaveBeenCalledOnce();});
 it("rejects expiry beyond thirty minutes",async()=>{const{db,tx}=setup();
 await expect(reserveSupplierOrJataStock(db as never,{lotId:"lot1",quantityMilli:1000,idempotencyKey:"x",expiresAt:new Date(now.getTime()+3600000),now})).rejects.toThrow();
 expect(tx.stockLot.updateMany).not.toHaveBeenCalled();});
 it("releases active reservation",async()=>{const{db,tx}=setup();
 tx.stockReservation.findUnique.mockResolvedValue({id:"res1",lotId:"lot1",locationId:"loc1",quantity:new Prisma.Decimal("2"),status:"ACTIVE",expiresAt:new Date(now.getTime()+60000)});
 tx.stockLot.findUnique.mockResolvedValue({id:"lot1",quantityReserved:new Prisma.Decimal("2"),quantityAvailable:new Prisma.Decimal("3"),status:"AVAILABLE"});
 await expect(releaseStockReservation(db as never,{reservationId:"res1",now})).resolves.toEqual({reservationId:"res1",status:"RELEASED",quantityMilli:2000});
 expect(tx.stockReservation.update).toHaveBeenCalledOnce();expect(tx.stockMovement.create).toHaveBeenCalledOnce();});
});
