import { AcctFeeInput, AcctInvoice, AcctPayment, AcctPaymentInput, Deps, ExternalPaymentRow, InvoiceLink, LedgerRow, PcInvoicePayment, PcPayment, ProviderError, Store, SyncSettings } from "@/lib/types";

export const SITE = "site1";

export function memoryStore() {
  const links: InvoiceLink[] = [];
  const ledger = new Map<string, LedgerRow>();
  const external = new Map<string, ExternalPaymentRow>();
  const kv = new Map<string, string>();
  const logs: { level: string; message: string }[] = [];
  const store: Store = {
    getTokens: async () => null,
    saveTokens: async () => {},
    getKv: async (k) => kv.get(k) ?? null,
    setKv: async (k, v) => void kv.set(k, v),
    getLinkByAcct: async (id) => links.find((l) => l.acctInvoiceId === id) ?? null,
    listLinks: async () => [...links],
    getLinkByPc: async (id) => links.find((l) => l.pcInvoiceId === id) ?? null,
    linkedElsewhere: async () => false,
    insertLink: async (l) => void links.push({ ...l }),
    updateLink: async (id, patch) => void Object.assign(links.find((l) => l.acctInvoiceId === id)!, patch),
    getLedger: async (id) => (ledger.has(id) ? { ...ledger.get(id)! } : null),
    claimLedger: async (row) => (ledger.has(row.pcPaymentId) ? false : (ledger.set(row.pcPaymentId, { ...row }), true)),
    updateLedger: async (id, patch) => void Object.assign(ledger.get(id)!, patch),
    countLedgerForInvoice: async (id) => [...ledger.values()].filter((r) => r.pcInvoiceId === id).length,
    listAttention: async () => [...ledger.values()].filter((r) => ["review", "uncertain", "posting"].includes(r.state)),
    resolveLedger: async (id, note) => void Object.assign(ledger.get(id)!, { state: "resolved", reason: note }),
    ledgerByAcctPayment: async (id) => [...ledger.values()].find((r) => r.acctPaymentId === id) ?? null,
    getExternal: async (id) => (external.has(id) ? { ...external.get(id)! } : null),
    upsertExternal: async (row) => void external.set(row.acctPaymentId, { ...row }),
    updateExternal: async (id, patch) => void Object.assign(external.get(id)!, patch),
    listExternalForInvoice: async (id) => [...external.values()].filter((r) => r.pcInvoiceId === id),
    listExternalAttention: async () => [...external.values()].filter((r) => ["review", "uncertain", "pushing"].includes(r.state)),
    saveCallback: async () => {},
    countCallbacks: async () => 0,
    callbackEvents: async () => [],
    setVerifier: async () => true,
    verifiersFor: async () => [],
    log: async (level, message) => void logs.push({ level, message }),
    recentLog: async () => logs,
  };
  return { store, links, ledger, external, kv, logs };
}

/**
 * A fake accounting system shaped like FreshBooks' behaviour (invoice 7 for $100.00, sent, unpaid), exposed
 * through the neutral AccountingApi. `invoice` is the live record: tests edit it to simulate changes.
 */
export function world(overrides: Partial<SyncSettings> = {}, acctOverrides: { fees?: boolean } = {}) {
  const mem = memoryStore();
  const invoice: AcctInvoice = {
    id: "7", number: "TEST-7", currency: "USD", totalCents: 10000, balanceCents: 10000, dueDate: "2026-10-30",
    customerId: "55", deleted: false, sendable: true, status: "sent",
  };
  const acctPayments = new Map<string, { cents: number; deleted: boolean; body: AcctPaymentInput }>();
  const fees = new Map<string, { deleted: boolean; body: AcctFeeInput }>();
  const acctCalls = { create: 0, update: 0, del: 0, fee: 0, feeDel: 0 };
  const fail = { create: null as ProviderError | null, fee: null as ProviderError | null };
  let nextId = 99;
  const balance = () => {
    let paid = 0;
    for (const p of acctPayments.values()) if (!p.deleted) paid += p.cents;
    invoice.balanceCents = invoice.totalCents - paid;
  };
  const toAcctPayment = (id: string, p: { cents: number; deleted: boolean; body: AcctPaymentInput }): AcctPayment => ({
    id, invoiceId: p.body.invoiceId, cents: p.cents, date: p.body.date, type: (p.body as any).type ?? (p.body.method === "ach" ? "Bank Transfer" : "Credit Card"), note: p.body.note, deleted: p.deleted,
  });
  const payments = new Map<string, PcPayment>();
  const pcInvoices: Record<string, unknown>[] = [];
  /** What Pay Center holds per invoice, keyed by our externalId: the payments[] array behaves like the real API. */
  const pcPaymentsOnInvoice = new Map<string, PcInvoicePayment[]>();

  const deps: Deps = {
    store: mem.store,
    settings: { notifyMode: "link", recordOn: "settled", reversals: "review", bookFees: false, externalPayments: false, webhookUrl: "https://app.test/hook/s", ...overrides },
    acct: {
      kind: "freshbooks",
      accountId: "acct",
      getInvoice: async () => structuredClone(invoice),
      getCustomer: async () => ({ firstName: "Pat", lastName: "Lee", email: "pat@example.invalid" }),
      createPayment: async (body) => {
        acctCalls.create++;
        if (fail.create) throw fail.create;
        const id = String(nextId++);
        acctPayments.set(id, { cents: body.cents, deleted: false, body });
        balance();
        return { id };
      },
      getPayment: async (id) => {
        const p = acctPayments.get(id);
        if (!p) throw new ProviderError("FreshBooks returned no payment", false);
        return toAcctPayment(id, p);
      },
      listInvoicePayments: async (invoiceId) =>
        [...acctPayments.entries()].filter(([, p]) => !p.deleted && p.body.invoiceId === invoiceId).map(([id, p]) => toAcctPayment(id, p)),
      updatePaymentAmount: async (id, cents) => {
        acctCalls.update++;
        acctPayments.get(id)!.cents = cents;
        balance();
      },
      deletePayment: async (id) => {
        acctCalls.del++;
        acctPayments.get(id)!.deleted = true;
        balance();
      },
      ...(acctOverrides.fees ? {
        createFee: async (body: AcctFeeInput) => {
          acctCalls.fee++;
          if (fail.fee) throw fail.fee;
          const id = `fee${nextId++}`;
          fees.set(id, { deleted: false, body });
          return { id };
        },
        deleteFee: async (id: string) => { acctCalls.feeDel++; fees.get(id)!.deleted = true; },
      } : {}),
    },
    pc: {
      siteId: SITE,
      addUpdateInvoice: async (body) => {
        pcInvoices.push(body);
        const key = String(body.externalId);
        if (Array.isArray(body.payments)) {
          // Upsert by externalId, like the documented behaviour; omitted = untouched.
          const cur = pcPaymentsOnInvoice.get(key) ?? [];
          const incoming = body.payments as PcInvoicePayment[];
          const merged = body.payments.length === 0 ? [] : incoming.length === 1 && cur.some((c) => c.externalId !== incoming[0].externalId)
            ? [...cur.filter((c) => c.externalId !== incoming[0].externalId), incoming[0]]
            : incoming;
          pcPaymentsOnInvoice.set(key, merged.map((e) => ({ _id: e._id ?? `pcpay-${e.externalId}`, ...e })));
        }
        return { _id: "pc7", link: "https://pay.example.invalid/abc" };
      },
      getInvoice: async (id) => ({ _id: id, payments: [...(pcPaymentsOnInvoice.get("freshbooks:acct:7") ?? [])] }),
      getPayment: async (id) => structuredClone(payments.get(id)!),
      listPayments: async () => ({ records: [...payments.values()], nextUpdatedAfter: "2026-10-12T00:00:00.000Z", recordsReturned: payments.size, limit: 100 }),
    },
  };

  const pay = (over: Partial<PcPayment> = {}): PcPayment => {
    const p: PcPayment = {
      _id: "pay1", site: SITE, status: "settled", type: "payment_card", amount: 10300, paidOn: "2026-10-12T15:00:00Z",
      isRefund: false, allocations: [{ refType: "Invoice", ref: "pc7", amount: 10000 }], ...over,
    };
    payments.set(p._id, p);
    return p;
  };

  /** A payment the merchant recorded by hand in the accounting system (a check, say). */
  const recordByHand = (id: string, cents: number, over: Partial<{ type: string; note: string; date: string; invoiceId: string }> = {}) => {
    acctPayments.set(id, { cents, deleted: false, body: { invoiceId: over.invoiceId ?? "7", customerId: "55", cents, date: over.date ?? "2026-11-28", method: "card", note: over.note ?? "", ...( { type: over.type ?? "Check" } as any) } });
    balance();
    return id;
  };

  return { deps, invoice, acctPayments, acctCalls, fees, fail, payments, pcInvoices, pcPaymentsOnInvoice, pay, recordByHand, ...mem };
}
