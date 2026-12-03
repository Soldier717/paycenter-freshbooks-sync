import { describe, expect, it } from "vitest";
import { catchUpExternalPayments, syncExternalPayment, syncInvoice, syncPayment } from "@/lib/sync";
import { ProviderError } from "@/lib/types";
import { world } from "./helpers";

const ON = { externalPayments: true } as const;

describe("accounting payment -> Pay Center", () => {
  it("records a check on Pay Center, allocated to the invoice, with our externalId", async () => {
    const w = world(ON);
    await syncInvoice(w.deps, "7");
    w.recordByHand("c1", 4000, { type: "Check", note: "Check #4521" });
    const r = await syncExternalPayment(w.deps, "c1", "create");
    expect(r).toMatchObject({ status: "pushed", pcInvoiceId: "pc7", cents: 4000 });
    expect(w.pcInvoices).toHaveLength(1); // the invoice itself is not rewritten
    expect(w.pcPaymentCalls.at(-1)).toEqual({
      externalId: "freshbooks:acct:payment:c1", type: "check", subType: "other", displayName: "Check #4521",
      amount: 4000, paidOn: "2026-11-28T12:00:00Z", status: "settled",
      allocations: [{ refType: "Invoice", ref: "pc7", amount: 4000 }],
    });
    expect(w.external.get("c1")).toMatchObject({ state: "pushed", pcInvoiceId: "pc7", pcPaymentId: "pcpay-freshbooks:acct:payment:c1" });
    expect(await syncExternalPayment(w.deps, "c1")).toMatchObject({ status: "already_pushed" });
  });

  it("maps cash, bank transfer and card-by-hand to Pay Center types", async () => {
    const w = world(ON);
    await syncInvoice(w.deps, "7");
    w.recordByHand("a", 100, { type: "Cash" });
    w.recordByHand("b", 100, { type: "Bank Transfer" });
    w.recordByHand("c", 100, { type: "Credit Card", note: "taken by phone" });
    for (const id of ["a", "b", "c"]) await syncExternalPayment(w.deps, id, "create");
    expect(w.pcPaymentCalls.map((c) => c.type)).toEqual(["cash", "ach", "payment_card"]);
  });

  it("is off unless the merchant opts in", async () => {
    const w = world();
    await syncInvoice(w.deps, "7");
    w.recordByHand("c1", 4000);
    expect((await syncExternalPayment(w.deps, "c1", "create")).status).toBe("skipped");
    expect(w.pcPaymentCalls).toHaveLength(0);
  });

  it("never sends our own Pay Center posting back around the loop", async () => {
    const w = world({ ...ON, recordOn: "captured" });
    await syncInvoice(w.deps, "7");
    w.pay({ status: "captured" });
    const posted = await syncPayment(w.deps, "pay1");
    expect(posted.status).toBe("posted");
    expect(await syncExternalPayment(w.deps, posted.acctPaymentId as string, "create")).toMatchObject({ status: "ignored" });
    expect(w.pcPaymentCalls).toHaveLength(0);
    expect(w.external.size).toBe(0);
  });

  it("recognises our posting by its note even before the ledger row carries the id", async () => {
    const w = world(ON);
    await syncInvoice(w.deps, "7");
    w.recordByHand("x1", 10000, { type: "Other", note: "Pay Center card payment pay9" });
    expect((await syncExternalPayment(w.deps, "x1", "create")).status).toBe("ignored");
  });

  it("updates in place when the amount or date changes", async () => {
    const w = world(ON);
    await syncInvoice(w.deps, "7");
    w.recordByHand("c1", 4000);
    await syncExternalPayment(w.deps, "c1", "create");
    w.acctPayments.get("c1")!.cents = 4500;
    expect((await syncExternalPayment(w.deps, "c1", "update")).status).toBe("updated");
    expect(w.pcExternal.get("freshbooks:acct:payment:c1")).toMatchObject({ amount: 4500, allocations: [{ ref: "pc7", amount: 4500 }] });
    expect(w.external.get("c1")!.cents).toBe(4500);
  });

  it("removes a deleted payment by marking the same record deleted", async () => {
    const w = world(ON);
    await syncInvoice(w.deps, "7");
    w.recordByHand("c1", 4000, { note: "Check #1" });
    w.recordByHand("c2", 1000, { note: "Cash" });
    await syncExternalPayment(w.deps, "c1", "create");
    await syncExternalPayment(w.deps, "c2", "create");
    w.acctPayments.get("c1")!.deleted = true;
    expect((await syncExternalPayment(w.deps, "c1", "delete")).status).toBe("removed");
    expect(w.pcPaymentCalls.at(-1)).toEqual({ externalId: "freshbooks:acct:payment:c1", _id: "pcpay-freshbooks:acct:payment:c1", deleted: true });
    expect(w.pcExternal.get("freshbooks:acct:payment:c2")).not.toHaveProperty("deleted");
    expect(w.external.get("c1")!.state).toBe("removed");
    expect((await syncExternalPayment(w.deps, "c1", "delete")).status).toBe("ignored");
  });

  it("holds an overpayment instead of pushing it", async () => {
    const w = world(ON);
    await syncInvoice(w.deps, "7");
    w.recordByHand("c1", 6000);
    w.recordByHand("c2", 5000);
    await syncExternalPayment(w.deps, "c1", "create");
    expect((await syncExternalPayment(w.deps, "c2", "create")).status).toBe("needs_review");
    expect((await w.store.listExternalAttention()).map((x) => x.acctPaymentId)).toEqual(["c2"]);
    expect(w.pcPaymentCalls).toHaveLength(1);
  });

  it("holds a rejected write for review, and an unknown outcome as uncertain, never retrying on its own", async () => {
    const w = world(ON);
    await syncInvoice(w.deps, "7");
    w.recordByHand("c1", 4000);
    w.recordByHand("c2", 1000);
    w.deps.pc.addUpdatePayment = async () => { throw new ProviderError("Pay Center HTTP 422: bad field", true); };
    expect((await syncExternalPayment(w.deps, "c1", "create")).status).toBe("needs_review");
    expect(w.external.get("c1")!.reason).toMatch(/422/);
    w.deps.pc.addUpdatePayment = async () => { throw new ProviderError("Pay Center did not respond", false); };
    expect((await syncExternalPayment(w.deps, "c2", "create")).status).toBe("uncertain");
  });

  it("skips payments on invoices Pay Center does not have", async () => {
    const w = world(ON);
    w.recordByHand("c1", 4000, { invoiceId: "8" });
    expect((await syncExternalPayment(w.deps, "c1", "create")).status).toBe("skipped");
  });

  it("ignores Pay Center's own echo of a mirrored payment", async () => {
    const w = world(ON);
    await syncInvoice(w.deps, "7");
    w.pay({ _id: "echo1", type: "check", status: "settled", amount: 4000, externalId: "freshbooks:acct:payment:c1", allocations: [{ refType: "Invoice", ref: "pc7", amount: 4000 }] });
    expect((await syncPayment(w.deps, "echo1")).status).toBe("ignored");
    expect(w.acctCalls.create).toBe(0);
  });

  it("links a partly paid invoice and records the prior check right after, when mirroring is on", async () => {
    const w = world(ON);
    w.recordByHand("c0", 2500, { type: "Check", note: "Deposit check" });
    expect((await syncInvoice(w.deps, "7")).status).toBe("linked");
    expect(w.pcInvoices[0]).not.toHaveProperty("payments");
    expect(w.pcPaymentCalls.at(-1)).toMatchObject({ externalId: "freshbooks:acct:payment:c0", type: "check", amount: 2500, allocations: [{ ref: "pc7", amount: 2500 }] });
    expect(w.external.get("c0")).toMatchObject({ state: "pushed", pcInvoiceId: "pc7" });
    const off = world();
    off.recordByHand("c0", 2500);
    expect((await syncInvoice(off.deps, "7")).status).toBe("skipped");
  });
});

describe("catch-up", () => {
  it("records hand-recorded payments on every linked invoice and skips ours", async () => {
    const w = world({ externalPayments: true, recordOn: "captured" });
    await syncInvoice(w.deps, "7");
    w.pay({ status: "captured", amount: 3000, allocations: [{ refType: "Invoice", ref: "pc7", amount: 3000 }] });
    await syncPayment(w.deps, "pay1");
    w.recordByHand("c1", 2000, { note: "Check #9" });
    expect(await catchUpExternalPayments(w.deps)).toMatchObject({ status: "done", invoices: 1, counts: { pushed: 1 } });
    expect((await catchUpExternalPayments(w.deps)).counts).toEqual({ already_pushed: 1 });
  });
});
