import { describe, expect, it, vi } from "vitest";
import { acknowledgeOwnPurchaseOrder } from "./supplier-order-acknowledgement";
const now=new Date("2026-11-30T12:00:00.000Z");
function setup(capabilities:string[]=["ORDER_ACKNOWLEDGE"]){const tx={
 supplierMembership:{findFirst:vi.fn().mockResolvedValue({capabilities})},
 purchaseOrder:{findUnique:vi.fn().mockResolvedValue({id:"po1",supplierId:"sup1",status:"SENT"}),updateMany:vi.fn().mockResolvedValue({count:1})},
 supplierAuditEvent:{create:vi.fn()}};
 const db={$transaction:vi.fn(async(fn:(client:typeof tx)=>Promise<unknown>)=>fn(tx))};return{db,tx};}
describe("supplier purchase order acknowledgement",()=>{
 it("acknowledges only its own sent PO",async()=>{const{db,tx}=setup();
 await expect(acknowledgeOwnPurchaseOrder(db as never,{purchaseOrderId:"po1",supplierId:"sup1",principalId:"pr1",acknowledgementReference:"SUP-ACK-1",now}))
 .resolves.toEqual({purchaseOrderId:"po1",status:"ACKNOWLEDGED"});
 expect(tx.purchaseOrder.updateMany).toHaveBeenCalledOnce();expect(tx.supplierAuditEvent.create).toHaveBeenCalledOnce();});
 it("denies missing ORDER_ACKNOWLEDGE",async()=>{const{db,tx}=setup(["ORDER_READ"]);
 await expect(acknowledgeOwnPurchaseOrder(db as never,{purchaseOrderId:"po1",supplierId:"sup1",principalId:"pr1",acknowledgementReference:"SUP-ACK-1",now})).rejects.toThrow();
 expect(tx.purchaseOrder.updateMany).not.toHaveBeenCalled();});
 it("denies a PO owned by another supplier",async()=>{const{db,tx}=setup();
 tx.purchaseOrder.findUnique.mockResolvedValue({id:"po1",supplierId:"other",status:"SENT"});
 await expect(acknowledgeOwnPurchaseOrder(db as never,{purchaseOrderId:"po1",supplierId:"sup1",principalId:"pr1",acknowledgementReference:"SUP-ACK-1",now})).rejects.toThrow();
 expect(tx.purchaseOrder.updateMany).not.toHaveBeenCalled();});
});
