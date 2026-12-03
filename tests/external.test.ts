import { describe, expect, it } from "vitest";
import { syncExternalPayment, syncInvoice, syncPayment } from "@/lib/sync";
import { ProviderError } from "@/lib/types";
import { world } from "./helpers";

const ON = { externalPayments: true } as const;

describe("accounting payment -> Pay Center invoice", () => {
  it("mirrors a check onto the Pay Center invoice with our externalId", async () => {
    const w = world(ON);
    await syncInvoice(w.deps, "7");
    w.recordByHand("c1", 4000, { type: "Check", note: "Check #4521" });
    const r = await syncExternalPayment(w.deps, "c1", "create");
    expect(r).toMatchObject({ status: "pushed", pcInvoiceId: "pc7", cents: 4000 });
    const push = w.pcInvoices.at(-1)!;
    expect(push).toMatchObject({ externalId: "freshbooks:acct:7", totals: { total: 10000 } }); // full invoice body, Pay Center validates it
    expect(push.payments).toEqual([{ externalId: "freshbooks:acct:payment:c1", amount: 4000, paidOn: "2026-11-28T12:00:00Z", displayName: "Check #4521", gatewayTransactionId: "freshbooks:acct:payment:c1", paymentGatewayTransaction: { id: "freshbooks:acct:payment:c1" } }]);
    expect(w.external.get("c1")).toMatchObject({ state: "pushed", pcInvoiceId: "pc7" });
    expect(await syncExternalPayment(w.deps, "c1")).toMatchObject({ status: "already_pushed" });
  });

  it("is off unless the merchant opts in", async () => {
    const w = world();
    await syncInvoice(w.deps, "7");
    w.recordByHand("c1", 4000);
    expect((await syncExternalPayment(w.deps, "c1", "create")).status).toBe("skipped");
    expect(w.pcInvoices).toHaveLength(1);
  });

  it("never sends our own Pay Center posting back around the loop", async () => {
    const w = world({ ...ON, recordOn: "captured" });
    await syncInvoice(w.deps, "7");
    w.pay({ status: "captured" });
    const posted = await syncPayment(w.deps, "pay1");
    expect(posted.status).toBe("posted");
    const id = posted.acctPaymentId as string;
    // FreshBooks fires payment.create for the record we just made.
    expect(await syncExternalPayment(w.deps, id, "create")).toMatchObject({ status: "ignored" });
    expect(w.pcInvoices).toHaveLength(1);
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
    expect(w.pcPaymentsOnInvoice.get("freshbooks:acct:7")).toMatchObject([{ externalId: "freshbooks:acct:payment:c1", amount: 4500 }]);
    expect(w.external.get("c1")!.cents).toBe(4500);
  });

  it("removes a deleted payment by resending the rest of the list, never an empty one", async () => {
    const w = world(ON);
    await syncInvoice(w.deps, "7");
    w.recordByHand("c1", 4000, { note: "Check #1" });
    w.recordByHand("c2", 1000, { note: "Cash" });
    await syncExternalPayment(w.deps, "c1", "create");
    await syncExternalPayment(w.deps, "c2", "create");
    w.acctPayments.get("c1")!.deleted = true;
    const r = await syncExternalPayment(w.deps, "c1", "delete");
    expect(r.status).toBe("removed");
    const push = w.pcInvoices.at(-1)!;
    expect(push.payments).toHaveLength(1);
    expect((push.payments as any[])[0]).toMatchObject({ externalId: "freshbooks:acct:payment:c2" });
    expect(w.external.get("c1")!.state).toBe("removed");
    // Deleting again is a no-op.
    expect((await syncExternalPayment(w.deps, "c1", "delete")).status).toBe("ignored");
  });

  it("holds for a person when Pay Center cannot be read before a removal", async () => {
    const w = world(ON);
    await syncInvoice(w.deps, "7");
    w.recordByHand("c1", 4000);
    await syncExternalPayment(w.deps, "c1", "create");
    w.deps.pc.getInvoice = async () => { throw new ProviderError("Pay Center HTTP 500", false); };
    w.acctPayments.get("c1")!.deleted = true;
    expect((await syncExternalPayment(w.deps, "c1", "delete")).status).toBe("needs_review");
    expect(w.pcInvoices).toHaveLength(2); // nothing was sent
    expect(w.external.get("c1")!.state).toBe("review");
  });

  it("holds an overpayment instead of pushing it", async () => {
    const w = world(ON);
    await syncInvoice(w.deps, "7");
    w.recordByHand("c1", 6000);
    w.recordByHand("c2", 5000);
    await syncExternalPayment(w.deps, "c1", "create");
    const r = await syncExternalPayment(w.deps, "c2", "create");
    expect(r.status).toBe("needs_review");
    expect(w.external.get("c2")!.state).toBe("review");
    expect((await w.store.listExternalAttention()).map((x) => x.acctPaymentId)).toEqual(["c2"]);
  });

  it("leaves the row uncertain when Pay Center's answer is unknown, never retrying on its own", async () => {
    const w = world(ON);
    await syncInvoice(w.deps, "7");
    w.recordByHand("c1", 4000);
    const real = w.deps.pc.addUpdateInvoice;
    w.deps.pc.addUpdateInvoice = async () => { throw new ProviderError("Pay Center did not respond", false); };
    expect((await syncExternalPayment(w.deps, "c1", "create")).status).toBe("uncertain");
    expect(w.external.get("c1")!.state).toBe("uncertain");
    w.deps.pc.addUpdateInvoice = real;
  });

  it("skips payments on invoices Pay Center does not have", async () => {
    const w = world(ON);
    w.recordByHand("c1", 4000, { invoiceId: "8" });
    expect((await syncExternalPayment(w.deps, "c1", "create")).status).toBe("skipped");
  });

  it("ignores Pay Center's own echo of a mirrored payment", async () => {
    const w = world(ON);
    await syncInvoice(w.deps, "7");
    w.pay({ _id: "echo1", type: "external", status: "settled", amount: 4000, externalId: "freshbooks:acct:payment:c1", allocations: [{ refType: "Invoice", ref: "pc7", amount: 4000 }] });
    expect((await syncPayment(w.deps, "echo1")).status).toBe("ignored");
    expect(w.acctCalls.create).toBe(0);
  });

  it("links a partly paid invoice and carries the prior check along when mirroring is on", async () => {
    const w = world(ON);
    w.recordByHand("c0", 2500, { type: "Check", note: "Deposit check" });
    const r = await syncInvoice(w.deps, "7");
    expect(r.status).toBe("linked");
    expect(w.pcInvoices[0].payments).toMatchObject([{ externalId: "freshbooks:acct:payment:c0", amount: 2500, paidOn: "2026-11-28T12:00:00Z", displayName: "Check — Deposit check" }]);
    expect(w.external.get("c0")).toMatchObject({ state: "pushed", pcInvoiceId: "pc7" });
    // And still refuses when mirroring is off.
    const off = world();
    off.recordByHand("c0", 2500);
    expect((await syncInvoice(off.deps, "7")).status).toBe("skipped");
  });
});

describe("catch-up", () => {
  it("mirrors hand-recorded payments on every linked invoice and skips ours", async () => {
    const { catchUpExternalPayments } = await import("@/lib/sync");
    const w = world({ externalPayments: true, recordOn: "captured" });
    await syncInvoice(w.deps, "7");
    w.pay({ status: "captured", amount: 3000, allocations: [{ refType: "Invoice", ref: "pc7", amount: 3000 }] });
    await syncPayment(w.deps, "pay1");
    w.recordByHand("c1", 2000, { note: "Check #9" });
    const r = await catchUpExternalPayments(w.deps);
    expect(r).toMatchObject({ status: "done", invoices: 1, counts: { pushed: 1 } });
    expect(w.external.get("c1")!.state).toBe("pushed");
    expect((await catchUpExternalPayments(w.deps)).counts).toEqual({ already_pushed: 1 });
  });
});
