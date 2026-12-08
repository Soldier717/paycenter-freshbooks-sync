import { createHash } from "node:crypto";
import { easternDate } from "./money";
import { AcctCustomer, AcctInvoice, AcctPayment, Deps, ExternalPaymentRow, LedgerRow, PcPayment, ProviderError } from "./types";

const REVERSED = new Set(["returned", "voided", "chargebacked"]);
/** Attempts that never took money. Nothing to post, nothing to wait for. */
const DEAD = new Set(["declined", "failed", "error", "expired", "cancelled", "canceled", "rejected"]);
const REFUND_DONE = new Set(["refunded", "refundSettled"]);
const REFUND_STATES = new Set(["refunded", "refundSettled", "refundRequested", "refundFailed"]);

/** Pay Center's words for money that did not go through a gateway. */
const EXTERNAL_TYPES = new Set(["external", "manual", "cash", "check", "cheque", "other", "offline"]);

export interface Result { status: string; [k: string]: unknown }

const externalIdFor = (kind: string, accountId: string, paymentId: string) => `${kind}:${accountId}:payment:${paymentId}`;

/** A payment this service created in the accounting system (card/ACH posted from Pay Center) carries this note. */
export const isOurPosting = (p: AcctPayment) => /^Pay Center (card|ACH) payment /.test(p.note ?? "");

function displayNameFor(p: AcctPayment): string {
  const type = (p.type || "Other").trim();
  const note = (p.note || "").trim();
  // "Check #4521" reads better on the customer's page than "Check — Check #4521".
  if (note && note.toLowerCase().startsWith(type.toLowerCase())) return note.slice(0, 60);
  return (note ? `${type} — ${note}` : type).slice(0, 60);
}

/** Pay Center's payment type words for the accounting system's method words. */
function pcTypeFor(p: AcctPayment): { type: string; subType: string } {
  const t = (p.type || "").toLowerCase();
  if (t.includes("check") || t.includes("cheque")) return { type: "check", subType: "other" };
  if (t.includes("cash")) return { type: "cash", subType: "cash" };
  if (t.includes("bank") || t.includes("ach") || t.includes("transfer") || t.includes("wire")) return { type: "ach", subType: "checking" };
  if (t.includes("card") || t.includes("visa") || t.includes("master") || t.includes("amex") || t.includes("discover")) return { type: "payment_card", subType: "other" };
  return { type: "cash", subType: "other" };
}

/** The Add/Update Payment body for a hand-recorded payment, applied to its Pay Center invoice. */
function externalEntry(kind: string, accountId: string, p: AcctPayment, pcInvoiceId: string): Record<string, unknown> {
  return {
    externalId: externalIdFor(kind, accountId, p.id),
    ...pcTypeFor(p),
    displayName: displayNameFor(p),
    amount: p.cents,
    paidOn: `${p.date}T12:00:00Z`,
    status: "settled",
    allocations: [{ refType: "Invoice", ref: pcInvoiceId, amount: p.cents }],
  };
}

function fingerprint(body: Record<string, unknown>): string {
  const { webhookUrl: _w, customer: _c, ...core } = body;
  const sorted = Object.entries(core).sort(([a], [b]) => a.localeCompare(b));
  return createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

/**
 * Pay Center needs a customer account name whenever the contact has no first or last name (a client set up
 * under a business name or an email only). Send one always so it never has to guess: the business name first,
 * then the person's name, then the email or phone as a last resort.
 */
export function accountNameFor(c: AcctCustomer): string {
  const person = [c.firstName, c.lastName].map((s) => (s ?? "").trim()).filter(Boolean).join(" ");
  return ((c.company ?? "").trim() || person || (c.email ?? "").trim() || (c.mobilePhone ?? "").trim()).slice(0, 100);
}

function invoiceBody(inv: AcctInvoice, kind: string, accountId: string): Record<string, unknown> {
  return {
    externalId: `${kind}:${accountId}:${inv.id}`,
    invoiceNumber: String(inv.number),
    description: `Payment for invoice ${inv.number}`,
    totals: { total: inv.totalCents },
    invoiceTermName: null,
    dueDate: String(inv.dueDate).slice(0, 10),
    options: { tippingEnabled: false },
  };
}

/** Accounting invoice -> Pay Center payment request. Safe to call repeatedly. */
export async function syncInvoice(deps: Deps, invoiceId: string): Promise<Result> {
  const { store, acct, pc, settings } = deps;
  const inv = await acct.getInvoice(invoiceId);
  if (String(inv.id) !== String(invoiceId)) throw new Error("Invoice ID mismatch");
  const link = await store.getLinkByAcct(String(invoiceId));

  if (!inv.deleted && inv.currency !== "USD") return { status: "skipped", reason: "Only USD invoices are supported" };
  const body = invoiceBody(inv, acct.kind, acct.accountId);
  if (settings.webhookUrl) body.webhookUrl = settings.webhookUrl;
  const print = fingerprint(body);

  if (link) {
    if (inv.deleted) {
      await store.log("review", "Invoice was deleted or voided after a payment request was created", { invoiceId });
      return { status: "needs_review", reason: "Invoice deleted after it was linked" };
    }
    if (link.fingerprint === print) return { status: "already_linked", payLink: link.payLink };
    if ((await store.countLedgerForInvoice(link.pcInvoiceId)) > 0) {
      await store.log("review", "Invoice changed after payments were received", { invoiceId });
      return { status: "needs_review", reason: "Invoice changed after payments were received" };
    }
    await pc.addUpdateInvoice(body);
    await store.updateLink(link.acctInvoiceId, {
      fingerprint: print,
      totalCents: inv.totalCents,
      invoiceNumber: String(inv.number),
    });
    await store.log("info", "Updated Pay Center invoice after an edit", { invoiceId });
    return { status: "updated", payLink: link.payLink };
  }

  if (inv.deleted) return { status: "skipped", reason: "Invoice is deleted" };
  if (!inv.sendable) return { status: "skipped", reason: `Invoice status is ${inv.status}` };
  const total = inv.totalCents;
  if (total <= 0) return { status: "skipped", reason: "Invoice total must be positive" };
  // Payments already recorded by hand (a deposit, a check) ride along on the first push so the link shows the real balance.
  let priorPayments: AcctPayment[] = [];
  if (inv.balanceCents !== total) {
    if (!settings.externalPayments || !acct.listInvoicePayments)
      return { status: "skipped", reason: "Invoice must be wholly unpaid when first linked" };
    priorPayments = (await acct.listInvoicePayments(String(invoiceId))).filter((p) => !isOurPosting(p));
    const paid = priorPayments.reduce((n, p) => n + p.cents, 0);
    if (paid !== total - inv.balanceCents)
      return { status: "skipped", reason: "Invoice payments on file do not add up to the balance; link it once they are tidy" };
  }

  if (settings.notifyMode === "customer" && inv.customerId) {
    const c = await acct.getCustomer(String(inv.customerId));
    if (c.email || c.mobilePhone) {
      body.customer = {
        externalId: `${acct.kind}:${acct.accountId}:${inv.customerId}`,
        accountName: accountNameFor(c),
        primaryContact: { firstName: c.firstName ?? "", lastName: c.lastName ?? "", email: c.email, mobilePhone: c.mobilePhone },
      };
    }
  }

  const res = await pc.addUpdateInvoice(body);
  if (!res._id) throw new Error("Pay Center returned no invoice id");
  await store.insertLink({
    acctInvoiceId: String(invoiceId),
    pcInvoiceId: res._id,
    invoiceNumber: String(inv.number),
    totalCents: total,
    fingerprint: print,
    payLink: res.link ?? null,
  });
  for (const p of priorPayments) {
    const row: ExternalPaymentRow = {
      acctPaymentId: p.id, acctInvoiceId: String(invoiceId), pcInvoiceId: res._id,
      externalId: externalIdFor(acct.kind, acct.accountId, p.id), cents: p.cents, paidOn: p.date,
      displayName: displayNameFor(p), state: "pushing", reason: null,
    };
    await store.upsertExternal(row);
    try {
      const r = await pc.addUpdatePayment(externalEntry(acct.kind, acct.accountId, p, res._id));
      await store.updateExternal(p.id, { state: "pushed", pcPaymentId: r._id ?? null });
    } catch (err) {
      const definite = err instanceof ProviderError && err.definite;
      await holdExternal(deps, row, definite ? `Pay Center rejected a prior payment (${(err as Error).message})` : "Pay Center write outcome unknown for a prior payment", definite ? "review" : "uncertain");
    }
  }
  const customer = body.customer as { primaryContact?: { email?: string; mobilePhone?: string } } | undefined;
  await store.log("info", `Linked ${acct.kind === "quickbooks" ? "QuickBooks" : "FreshBooks"} invoice to Pay Center`, {
    invoiceId, pcInvoiceId: res._id,
    customerSent: customer ? { email: !!customer.primaryContact?.email, mobile: !!customer.primaryContact?.mobilePhone } : "no (link only)",
    priorPayments: priorPayments.length || undefined,
  });
  return { status: "linked", pcInvoiceId: res._id, payLink: res.link ?? null };
}

async function hold(deps: Deps, p: PcPayment, reason: string, pcInvoiceId: string | null = null): Promise<Result> {
  const { store } = deps;
  const existing = await store.getLedger(p._id);
  if (existing) await store.updateLedger(p._id, { state: "review", reason });
  else
    await store.claimLedger({
      pcPaymentId: p._id, pcInvoiceId, kind: p.isRefund ? "refund" : "payment",
      state: "review", acctPaymentId: null, cents: 0, feeCents: 0, feeTxnId: null, reason,
    });
  await store.log("review", reason, { pcPaymentId: p._id });
  return { status: "needs_review", reason };
}

/** Marks the outcome of an accounting write that failed. Never retried automatically. */
async function failedWrite(deps: Deps, pcPaymentId: string, err: unknown): Promise<Result> {
  const definite = err instanceof ProviderError && err.definite;
  const system = deps.acct.kind === "quickbooks" ? "QuickBooks" : "FreshBooks";
  const reason = definite
    ? `${system} rejected the write (${(err as ProviderError).message})`
    : `${system} write outcome unknown; check ${system} before retrying`;
  await deps.store.updateLedger(pcPaymentId, { state: definite ? "review" : "uncertain", reason });
  await deps.store.log("error", reason, { pcPaymentId });
  return { status: definite ? "needs_review" : "uncertain", reason };
}

/**
 * The customer fee on a payment, in cents, exactly as Pay Center reports it. Nothing is computed from a
 * percentage: when Pay Center reports the fee itself that figure is used; otherwise the fee is the whole
 * of what the customer paid beyond the invoice allocation (tipping is off on every request we create).
 * Returns null when the figures Pay Center reports do not add up, so nothing gets booked on a guess.
 */
export function feeFor(p: PcPayment, applied: number): number | null {
  const reported = [p.extraFees, p.extra_fees].find((v) => typeof v === "number") as number | undefined;
  const tip = typeof p.tip === "number" ? p.tip : 0;
  const rest = p.amount - applied - tip;
  if (!Number.isInteger(rest) || rest < 0) return null;
  if (reported !== undefined) return Number.isInteger(reported) && reported === rest ? reported : null;
  return rest;
}

/** Pay Center payment -> accounting system. Always works from the payment as Pay Center reports it now. */
export async function syncPayment(deps: Deps, pcPaymentId: string): Promise<Result> {
  const { store, acct, pc, settings } = deps;
  const p = await pc.getPayment(pcPaymentId);
  if (p._id !== pcPaymentId || p.site !== pc.siteId) throw new Error("Payment identity or site mismatch");
  const row = await store.getLedger(p._id);

  if (p.isRefund) return syncRefund(deps, p, row);

  if (REVERSED.has(p.status)) {
    if (!row) return { status: "ignored", reason: `Payment ${p.status} before it was ever posted` };
    if (row.state === "reversed") return { status: "already_reversed" };
    if (row.state === "resolved") return { status: "resolved", reason: row.reason };
    if (row.state !== "posted" || !row.acctPaymentId) return { status: "needs_review", reason: row.reason };
    if (settings.reversals !== "auto")
      return hold(deps, p, `Payment ${p.status} after it was posted; reverse it in the accounting system`);
    try {
      await acct.deletePayment(row.acctPaymentId);
      if (row.feeTxnId && acct.deleteFee) await acct.deleteFee(row.feeTxnId);
    } catch (err) {
      return failedWrite(deps, p._id, err);
    }
    await store.updateLedger(p._id, { state: "reversed", reason: `Payment ${p.status}` });
    await store.log("info", `Removed the posted payment after it was ${p.status}`, { pcPaymentId, feeRemoved: !!(row.feeTxnId && acct.deleteFee) });
    return { status: "reversed" };
  }

  // A refund arrives as its own payment record, so the original needs no action here.
  if (REFUND_STATES.has(p.status)) return { status: "ignored", reason: "Handled by the refund record" };

  if (DEAD.has(p.status)) {
    // A declined attempt that was somehow posted earlier is a problem worth a human's eyes.
    if (row && row.state === "posted") return hold(deps, p, `Payment is now ${p.status} but was posted to the accounting system`);
    return { status: "declined", providerStatus: p.status };
  }

  const ready = p.status === "settled" || (settings.recordOn === "captured" && p.status === "captured");
  if (!ready) return { status: "waiting", providerStatus: p.status };

  if (row) {
    if (row.state === "posted") return { status: "already_posted", acctPaymentId: row.acctPaymentId };
    if (row.state === "resolved") return { status: "resolved", reason: row.reason };
    return { status: row.state === "posting" ? "in_progress" : "needs_review", reason: row.reason };
  }

  // A payment we mirrored from the accounting system comes back as a Pay Center payment record too; it is already booked there.
  if (typeof p.externalId === "string" && p.externalId.startsWith(`${acct.kind}:${acct.accountId}:payment:`))
    return { status: "ignored", reason: "Payment was recorded in the accounting system and mirrored here" };
  if (!["payment_card", "ach"].includes(p.type)) {
    if (EXTERNAL_TYPES.has(String(p.type).toLowerCase())) return { status: "ignored", reason: `External ${p.type} payment; nothing to post` };
    return hold(deps, p, `Unsupported payment type ${p.type}`);
  }
  const allocs = p.allocations ?? [];
  if (allocs.length !== 1 || allocs[0].refType !== "Invoice")
    return hold(deps, p, "Payment is not allocated to exactly one invoice");
  const applied = allocs[0].amount;
  if (!Number.isInteger(applied) || applied <= 0 || applied > p.amount)
    return hold(deps, p, "Invoice allocation is not a valid amount");

  const link = await store.getLinkByPc(allocs[0].ref);
  if (!link) {
    // Two merchants can share one Pay Center site; the other merchant's payments are theirs to handle.
    if (await store.linkedElsewhere(allocs[0].ref)) return { status: "ignored", reason: "Invoice belongs to another merchant on this site" };
    return hold(deps, p, "Payment is for an invoice this service did not create", allocs[0].ref);
  }

  const inv = await acct.getInvoice(link.acctInvoiceId);
  if (inv.deleted || inv.currency !== "USD")
    return hold(deps, p, "Invoice is deleted or not in USD", link.pcInvoiceId);
  if (applied > inv.balanceCents)
    return hold(deps, p, "Payment is more than the invoice balance; another payment may have been recorded", link.pcInvoiceId);

  // The fee is settled before anything is written, so a payment whose parts do not add up is held whole.
  const wantFee = settings.bookFees && !!acct.createFee;
  const fee = feeFor(p, applied);
  if (wantFee && fee === null)
    return hold(deps, p, "Pay Center's invoice amount and fee do not add up to the amount paid; nothing booked", link.pcInvoiceId);

  // Record the intent first, so a crash or a second notification can never post twice.
  const claimed = await store.claimLedger({
    pcPaymentId: p._id, pcInvoiceId: link.pcInvoiceId, kind: "payment",
    state: "posting", acctPaymentId: null, cents: applied, feeCents: wantFee ? fee ?? 0 : 0, feeTxnId: null, reason: null,
  });
  if (!claimed) return { status: "in_progress" };

  const method = p.type === "ach" ? "ach" : "card";
  const date = easternDate(p.paidOn);
  let acctPaymentId: string;
  try {
    const created = await acct.createPayment({
      invoiceId: link.acctInvoiceId,
      customerId: inv.customerId,
      cents: applied, // fees and tips are never part of the invoice payment
      date,
      method,
      note: `Pay Center ${method === "ach" ? "ACH" : "card"} payment ${p._id}`,
    });
    acctPaymentId = created.id;
  } catch (err) {
    return failedWrite(deps, p._id, err);
  }
  await store.updateLedger(p._id, { state: "posted", acctPaymentId });
  await store.log("info", "Posted payment", {
    pcPaymentId, acctPaymentId, cents: applied, feeCents: fee,
    // What Pay Center reported, so the fee field names can be confirmed from a real payment.
    reported: { fields: Object.keys(p), amount: p.amount, extraFees: p.extraFees ?? p.extra_fees ?? null, tip: p.tip ?? null },
  });

  // The fee is its own record in its own income account. Its failure never un-posts the payment.
  let feeTxnId: string | null = null;
  if (wantFee && fee && fee > 0) {
    try {
      feeTxnId = (await acct.createFee!({
        customerId: inv.customerId, cents: fee, date, invoiceNumber: link.invoiceNumber,
        note: `${method === "ach" ? "ACH" : "Card"} fee on invoice ${link.invoiceNumber}, Pay Center payment ${p._id}`,
      })).id;
      await store.updateLedger(p._id, { feeTxnId });
      await store.log("info", "Booked customer fee", { pcPaymentId, feeTxnId, feeCents: fee });
    } catch (err) {
      const reason = `Payment posted, but the ${fee / 100} fee could not be booked (${(err as Error).message}); add it by hand`;
      await store.updateLedger(p._id, { state: "review", reason });
      await store.log("error", reason, { pcPaymentId });
      return { status: "needs_review", reason, acctPaymentId, cents: applied };
    }
  }
  return { status: "posted", acctPaymentId, cents: applied, feeCents: feeTxnId ? fee : 0, feeTxnId };
}

async function syncRefund(deps: Deps, p: PcPayment, row: LedgerRow | null): Promise<Result> {
  const { store, acct, settings } = deps;
  if (!REFUND_DONE.has(p.status)) return { status: "waiting", providerStatus: p.status };
  if (row) return { status: row.state === "applied" ? "already_applied" : "needs_review", reason: row.reason };

  const orig = p.origPayment ? await store.getLedger(p.origPayment) : null;
  if (!orig) return { status: "ignored", reason: "Refund of a payment that was never posted" };
  if (orig.state !== "posted" || !orig.acctPaymentId)
    return hold(deps, p, "Refund of a payment that is not cleanly posted", orig.pcInvoiceId);
  if (settings.reversals !== "auto")
    return hold(deps, p, "Refund issued after the payment was posted; adjust the accounting system", orig.pcInvoiceId);

  const allocs = p.allocations ?? [];
  const refunded = allocs.length === 1 ? allocs[0].amount : p.amount;
  if (!Number.isInteger(refunded) || refunded <= 0) return hold(deps, p, "Refund amount is not valid", orig.pcInvoiceId);

  const claimed = await store.claimLedger({
    pcPaymentId: p._id, pcInvoiceId: orig.pcInvoiceId, kind: "refund",
    state: "posting", acctPaymentId: orig.acctPaymentId, cents: refunded, feeCents: 0, feeTxnId: null, reason: null,
  });
  if (!claimed) return { status: "in_progress" };

  const remaining = orig.cents - refunded;
  try {
    if (remaining <= 0) await acct.deletePayment(orig.acctPaymentId);
    else await acct.updatePaymentAmount(orig.acctPaymentId, remaining);
  } catch (err) {
    return failedWrite(deps, p._id, err);
  }
  await store.updateLedger(orig.pcPaymentId, remaining <= 0 ? { state: "reversed", reason: "Fully refunded" } : { cents: remaining });
  await store.updateLedger(p._id, { state: "applied" });
  await store.log("info", "Applied refund", {
    pcPaymentId: p._id, refunded, remaining: Math.max(remaining, 0),
    feeNote: orig.feeTxnId ? "The booked fee was left as is; adjust it by hand if Pay Center refunded the fee too" : undefined,
  });
  return { status: "refund_applied", remainingCents: Math.max(remaining, 0) };
}

async function holdExternal(deps: Deps, row: ExternalPaymentRow, reason: string, state: "review" | "uncertain" = "review"): Promise<Result> {
  await deps.store.upsertExternal({ ...row, state, reason });
  await deps.store.log(state === "review" ? "review" : "error", reason, { acctPaymentId: row.acctPaymentId, pcInvoiceId: row.pcInvoiceId });
  return { status: state === "review" ? "needs_review" : "uncertain", reason };
}

/**
 * Accounting-system payment -> Pay Center invoice. Mirrors a payment the merchant recorded by hand (check, cash, ...)
 * onto the Pay Center invoice's payments[] so the customer's link shows the real balance. Our own card/ACH postings
 * are recognised and skipped, so a payment never makes a round trip. Safe to call repeatedly.
 */
export async function syncExternalPayment(deps: Deps, acctPaymentId: string, event: "create" | "update" | "delete" = "update"): Promise<Result> {
  const { store, acct, pc, settings } = deps;
  if (!settings.externalPayments) return { status: "skipped", reason: "External payment mirroring is off for this merchant" };
  if (!acct.getPayment) return { status: "skipped", reason: `${acct.kind} cannot report payments` };

  // Loop guard: this is the FreshBooks/QuickBooks record of a Pay Center payment we posted ourselves.
  if (await store.ledgerByAcctPayment(acctPaymentId)) return { status: "ignored", reason: "Our own posting of a Pay Center payment" };
  const p = await acct.getPayment(acctPaymentId);
  if (String(p.id) !== String(acctPaymentId)) throw new Error("Payment ID mismatch");
  if (isOurPosting(p)) return { status: "ignored", reason: "Our own posting of a Pay Center payment" };

  const existing = await store.getExternal(acctPaymentId);
  const gone = p.deleted || event === "delete";

  if (!p.invoiceId) {
    if (existing && existing.state === "pushed") return removeExternal(deps, existing, "Payment was detached from its invoice");
    return { status: "skipped", reason: "Payment is not applied to an invoice" };
  }
  const link = await store.getLinkByAcct(String(p.invoiceId));
  if (!link) {
    if (existing && existing.state === "pushed") return removeExternal(deps, existing, "Payment moved to an invoice Pay Center does not have");
    return { status: "skipped", reason: "Invoice is not on Pay Center" };
  }

  if (gone) {
    if (!existing || existing.state === "removed") return { status: "ignored", reason: "Payment was never mirrored" };
    if (existing.state === "resolved") return { status: "resolved", reason: existing.reason };
    return removeExternal(deps, existing, "Payment deleted in the accounting system");
  }

  if (existing?.state === "resolved") return { status: "resolved", reason: existing.reason };
  if (existing?.pcInvoiceId && existing.pcInvoiceId !== link.pcInvoiceId && existing.state === "pushed") {
    // Moved between invoices: take it off the old one first.
    const r = await removeExternal(deps, existing, "Payment moved to another invoice");
    if (r.status !== "removed") return r;
  }

  const row: ExternalPaymentRow = {
    acctPaymentId: p.id, acctInvoiceId: String(p.invoiceId), pcInvoiceId: link.pcInvoiceId,
    externalId: externalIdFor(acct.kind, acct.accountId, p.id), cents: p.cents, paidOn: p.date,
    displayName: displayNameFor(p), state: "pushing", reason: null,
  };
  if (!Number.isInteger(p.cents) || p.cents <= 0) return holdExternal(deps, row, "Payment amount is not valid");
  if (existing?.state === "pushed" && existing.cents === p.cents && existing.paidOn === p.date && existing.displayName === row.displayName)
    return { status: "already_pushed" };

  // Never push more than the invoice can take: Pay Center's own card/ACH payments plus everything mirrored so far.
  const posted = await store.countLedgerForInvoice(link.pcInvoiceId);
  const others = (await store.listExternalForInvoice(link.pcInvoiceId)).filter((r) => r.acctPaymentId !== p.id && r.state === "pushed");
  const mirrored = others.reduce((n, r) => n + r.cents, 0);
  if (posted === 0 && mirrored + p.cents > link.totalCents)
    return holdExternal(deps, row, "Payments recorded exceed the invoice total; check the invoice before Pay Center is updated");

  await store.upsertExternal({ ...row, pcPaymentId: existing?.pcPaymentId ?? null });
  let saved: { _id?: string };
  try {
    saved = await pc.addUpdatePayment(externalEntry(acct.kind, acct.accountId, p, link.pcInvoiceId));
  } catch (err) {
    const definite = err instanceof ProviderError && err.definite;
    return holdExternal(deps, row, definite ? `Pay Center rejected the payment (${(err as Error).message})` : "Pay Center write outcome unknown; check the invoice on Pay Center", definite ? "review" : "uncertain");
  }
  await store.updateExternal(p.id, { state: "pushed", reason: null, pcPaymentId: saved._id ?? existing?.pcPaymentId ?? null });
  await store.log("info", `${existing ? "Updated" : "Mirrored"} an accounting-system payment on the Pay Center invoice`, {
    acctPaymentId: p.id, pcInvoiceId: link.pcInvoiceId, cents: p.cents, displayName: row.displayName,
  });
  return { status: existing ? "updated" : "pushed", pcInvoiceId: link.pcInvoiceId, cents: p.cents };
}

/**
 * One-time catch-up: walks every linked invoice, reads its payments from the accounting system, and mirrors any
 * hand-recorded ones Pay Center does not have yet. Safe to repeat; already-mirrored payments are left alone.
 */
export async function catchUpExternalPayments(deps: Deps): Promise<Result> {
  const { store, acct, settings } = deps;
  if (!settings.externalPayments) return { status: "skipped", reason: "External payment mirroring is off for this merchant" };
  if (!acct.listInvoicePayments) return { status: "skipped", reason: `${acct.kind} cannot list payments` };
  const counts: Record<string, number> = {};
  const bump = (k: string) => (counts[k] = (counts[k] ?? 0) + 1);
  let invoices = 0;
  for (const link of await store.listLinks()) {
    invoices++;
    let payments: AcctPayment[];
    try {
      payments = await acct.listInvoicePayments(link.acctInvoiceId);
    } catch (err) {
      await store.log("error", "Catch-up could not read invoice payments", { acctInvoiceId: link.acctInvoiceId, error: String(err) });
      bump("unreadable");
      continue;
    }
    for (const p of payments) {
      if (isOurPosting(p)) continue;
      const r = await syncExternalPayment(deps, p.id, "update");
      bump(r.status);
    }
  }
  await store.log("info", "Catch-up of hand-recorded payments finished", { invoices, counts });
  return { status: "done", invoices, counts };
}

/** Takes one mirrored payment off its Pay Center invoice: the same record, marked deleted. */
async function removeExternal(deps: Deps, row: ExternalPaymentRow, why: string): Promise<Result> {
  const { store, pc } = deps;
  try {
    await pc.addUpdatePayment({ externalId: row.externalId, ...(row.pcPaymentId ? { _id: row.pcPaymentId } : {}), deleted: true });
  } catch (err) {
    const definite = err instanceof ProviderError && err.definite;
    return holdExternal(deps, row, definite ? `${why}, but Pay Center refused to remove it (${(err as Error).message})` : `${why}; Pay Center write outcome unknown`, definite ? "review" : "uncertain");
  }
  await store.upsertExternal({ ...row, state: "removed", reason: why });
  await store.log("info", "Removed a mirrored payment from the Pay Center invoice", { acctPaymentId: row.acctPaymentId, pcInvoiceId: row.pcInvoiceId, why });
  return { status: "removed", reason: why };
}

/** Catches anything a webhook missed. Walks Pay Center payments changed since the last run. */
export async function reconcile(deps: Deps, opts: { full?: boolean } = {}): Promise<Result> {
  const { store, pc } = deps;
  // full = look back as far as Pay Center allows (7 days) and leave the saved position alone.
  let cursor = opts.full ? null : await store.getKv("pc_payments_cursor");
  const counts: Record<string, number> = {};
  const payments: { id: string; providerStatus: string; type: string; result: string }[] = [];
  for (let page = 0; page < 25; page++) {
    const res = await pc.listPayments(cursor);
    for (const rec of res.records ?? []) {
      let status: string;
      try {
        status = (await syncPayment(deps, rec._id)).status;
      } catch (err) {
        status = "error";
        await store.log("error", "Reconcile could not process a payment", { pcPaymentId: rec._id, error: String(err) });
      }
      counts[status] = (counts[status] ?? 0) + 1;
      payments.push({ id: rec._id, providerStatus: rec.status, type: rec.type, result: status });
    }
    if (res.nextUpdatedAfter) {
      cursor = res.nextUpdatedAfter;
      if (!opts.full) await store.setKv("pc_payments_cursor", cursor);
    }
    if (!res.limit || (res.recordsReturned ?? 0) < res.limit) break;
  }
  return { status: "done", counts, payments };
}
