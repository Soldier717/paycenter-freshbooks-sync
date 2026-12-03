"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { depsFor, quickBooksClientFor, settingsFor, storeFor, systemName } from "@/lib/deps";
import { addUpdateSite, agency } from "@/lib/paycenter-agency";
import { ADMIN_COOKIE, adminCookieValue, hasAdminCookie, isAdminSecret } from "@/lib/guard";
import { createMerchant, getMerchant, issueConnectToken, updateMerchant } from "@/lib/merchants";
import { registerWebhooks } from "@/lib/onboarding";
import { ensureFeeItem, qbConfigured } from "@/lib/quickbooks";
import { catchUpExternalPayments, reconcile, syncInvoice } from "@/lib/sync";

const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const pick = <T extends string>(v: string, allowed: readonly T[], fallback: T): T => (allowed as readonly string[]).includes(v) ? (v as T) : fallback;

async function guard() {
  if (!(await hasAdminCookie())) redirect("/admin/login");
}
const back = (id: string, msg: string, bad = false): never =>
  redirect(`/admin/merchants/${id}?${bad ? "err" : "msg"}=${encodeURIComponent(msg)}`);

export async function login(form: FormData) {
  if (!isAdminSecret(str(form, "secret"))) redirect("/admin/login?error=1");
  (await cookies()).set(ADMIN_COOKIE, adminCookieValue(), {
    httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 30 * 24 * 3600,
  });
  redirect("/admin");
}

export async function logout() {
  (await cookies()).delete(ADMIN_COOKIE);
  redirect("/admin/login");
}

export async function addMerchant(form: FormData) {
  await guard();
  const name = str(form, "name");
  const ag = agency();
  const pcSiteId = str(form, "pcSiteId");
  // A site id typed in always means "use that site", whatever the dropdown says.
  const create = !!ag && str(form, "siteMode") !== "existing" && !pcSiteId;
  if (!name) redirect("/admin/merchants/new?error=" + encodeURIComponent("Merchant name is required"));
  if (!create && !pcSiteId) redirect("/admin/merchants/new?error=" + encodeURIComponent("Enter the Pay Center site id, or choose to create a new site"));
  if (create) {
    const missing = ["addressLine1", "city", "stateCode", "zipCode"].filter((k) => !str(form, k));
    if (missing.length)
      redirect("/admin/merchants/new?error=" + encodeURIComponent("Pay Center needs the business address (street, city, state, ZIP) to create a site. Fill it in, or choose an existing site."));
  }
  const accounting = pick(str(form, "accounting"), ["freshbooks", "quickbooks"] as const, "freshbooks");
  const qbEnv = pick(str(form, "qbEnv"), ["production", "sandbox"] as const, "production");
  if (accounting === "quickbooks" && !qbConfigured(qbEnv))
    redirect("/admin/merchants/new?error=" + encodeURIComponent(`QuickBooks ${qbEnv} keys are not configured on this server (QUICKBOOKS_${qbEnv === "sandbox" ? "SANDBOX_" : ""}CLIENT_ID)`));
  const m = await createMerchant({
    name,
    accounting,
    qbEnv,
    qbTrigger: pick(str(form, "qbTrigger"), ["open", "sent"] as const, "open"),
    bookFees: str(form, "bookFees") === "yes",
    externalPayments: str(form, "externalPayments") === "yes",
    pcBaseUrl: create ? ag!.baseUrl : str(form, "pcBaseUrl") || "https://api.paycenter.app",
    pcSiteId: create ? "pending" : pcSiteId,
    pcAccessToken: create ? null : str(form, "pcAccessToken") || null,
    acctAccountId: str(form, "acctAccountId") || null,
    notifyMode: pick(str(form, "notifyMode"), ["link", "customer"] as const, "customer"),
    recordOn: pick(str(form, "recordOn"), ["settled", "captured"] as const, "settled"),
    reversals: pick(str(form, "reversals"), ["review", "auto"] as const, "review"),
  });
  if (!create) redirect(`/admin/merchants/${m.id}?msg=${encodeURIComponent(`Merchant created. Next: connect ${systemName(m)}.`)}`);

  // Create the Pay Center site now that we have an id and a webhook secret for it.
  let site;
  try {
    site = await addUpdateSite({
      externalId: `pbs:${m.id}`,
      name,
      merchantId: str(form, "merchantId") || undefined,
      webhookUrl: settingsFor(m).webhookUrl!,
      location: { addressLine1: str(form, "addressLine1"), city: str(form, "city"), stateCode: str(form, "stateCode").toUpperCase(), zipCode: str(form, "zipCode"), phone: str(form, "phone") },
    });
  } catch (err) {
    await storeFor(m).log("error", "Pay Center site could not be created", { error: String(err) });
    back(m.id, `Merchant saved, but Pay Center did not create the site: ${(err as Error).message}. Enter a site id in Settings or try again.`, true);
  }
  await updateMerchant(m.id, { pcSiteId: site!.id });
  await storeFor(m).log("info", `Pay Center site ${site!.action}`, { pcSiteId: site!.id, agency: ag!.id });
  redirect(`/admin/merchants/${m.id}?msg=${encodeURIComponent(`Merchant created with Pay Center site ${site!.id}. Next: connect ${systemName(m)}.`)}`);
}

export async function saveMerchant(form: FormData) {
  await guard();
  const id = str(form, "id");
  await updateMerchant(id, {
    name: str(form, "name"),
    pcBaseUrl: str(form, "pcBaseUrl"),
    pcSiteId: str(form, "pcSiteId"),
    pcAccessToken: str(form, "pcAccessToken") || null,
    acctAccountId: str(form, "acctAccountId") || null,
    notifyMode: pick(str(form, "notifyMode"), ["link", "customer"] as const, "customer"),
    recordOn: pick(str(form, "recordOn"), ["settled", "captured"] as const, "settled"),
    reversals: pick(str(form, "reversals"), ["review", "auto"] as const, "review"),
    status: pick(str(form, "status"), ["setup", "active", "paused"] as const, "setup"),
    externalPayments: str(form, "externalPayments") === "yes",
    ...(form.has("qbTrigger") ? {
      qbTrigger: pick(str(form, "qbTrigger"), ["open", "sent"] as const, "open"),
      bookFees: str(form, "bookFees") === "yes",
      qbDepositAccountId: str(form, "qbDepositAccountId") || null,
      qbFeeItemId: str(form, "qbFeeItemId") || null,
    } : {}),
  });
  if (form.has("qbTrigger") && str(form, "bookFees") === "yes" && !str(form, "qbFeeItemId"))
    back(id, "Saved, but fees will not be booked until a fee item is chosen (or created with the button above).", true);
  back(id, "Saved.");
}

export async function makeConnectLink(form: FormData) {
  await guard();
  const id = str(form, "id");
  await issueConnectToken(id);
  back(id, "Connect link created. Send it to the merchant; it works for 7 days.");
}

/** QuickBooks: creates the "Card Processing Fee" service item and its income account, and selects it. */
export async function createFeeItem(form: FormData) {
  await guard();
  const id = str(form, "id");
  const m = await getMerchant(id);
  if (!m) redirect("/admin");
  try {
    const r = await ensureFeeItem(quickBooksClientFor(m), str(form, "itemName") || undefined, str(form, "accountName") || undefined, str(form, "incomeAccountId") || undefined);
    await updateMerchant(id, { qbFeeItemId: r.itemId, bookFees: true });
    await storeFor(m).log("info", "Fee item set", r);
    back(id, r.created.length ? `Created ${r.created.join(" and ")} in QuickBooks; fees will be booked there.` : "Fee item already existed in QuickBooks; selected it and turned fee booking on.");
  } catch (err) {
    if ((err as any)?.digest?.startsWith?.("NEXT_REDIRECT")) throw err;
    back(id, `Could not create the fee item: ${String(err)}`, true);
  }
}

export async function registerMerchantWebhooks(form: FormData) {
  await guard();
  const id = str(form, "id");
  const m = await getMerchant(id);
  if (!m) redirect("/admin");
  try {
    const out = await registerWebhooks(m);
    back(id, `Registered ${Object.keys(out).length} webhooks. FreshBooks verifies them within a few seconds.`);
  } catch (err) {
    if ((err as any)?.digest?.startsWith?.("NEXT_REDIRECT")) throw err;
    back(id, `Could not register webhooks: ${String(err)}`, true);
  }
}

export async function catchUpPayments(form: FormData) {
  await guard();
  const id = str(form, "id");
  const m = await getMerchant(id);
  if (!m) redirect("/admin");
  try {
    const r = await catchUpExternalPayments(depsFor(m));
    if (r.status !== "done") back(id, `Catch-up skipped: ${r.reason}`, true);
    const counts = Object.entries((r.counts as Record<string, number>) ?? {}).map(([k, v]) => `${v} ${k}`).join(", ") || "nothing to mirror";
    back(id, `Catch-up done across ${r.invoices} linked invoices: ${counts}.`);
  } catch (err) {
    if ((err as any)?.digest?.startsWith?.("NEXT_REDIRECT")) throw err;
    back(id, `Catch-up failed: ${String(err)}`, true);
  }
}

export async function recheckPayments(form: FormData) {
  await guard();
  const id = str(form, "id");
  const m = await getMerchant(id);
  if (!m) redirect("/admin");
  try {
    const r = await reconcile(depsFor(m), { full: true });
    const counts = Object.entries((r.counts as Record<string, number>) ?? {}).map(([k, v]) => `${v} ${k}`).join(", ") || "no payments in the last 7 days";
    back(id, `Re-check done: ${counts}.`);
  } catch (err) {
    if ((err as any)?.digest?.startsWith?.("NEXT_REDIRECT")) throw err;
    back(id, `Re-check failed: ${String(err)}`, true);
  }
}

export async function resolveExternal(form: FormData) {
  await guard();
  const id = str(form, "merchant"), acctPaymentId = str(form, "acctPaymentId");
  const m = await getMerchant(id);
  if (!m) redirect("/admin");
  const note = str(form, "note") || "Resolved by hand";
  await storeFor(m).updateExternal(acctPaymentId, { state: "resolved", reason: note });
  await storeFor(m).log("info", "Mirrored payment marked resolved", { acctPaymentId, note });
  back(id, "Marked resolved.");
}

export async function resolveItem(form: FormData) {
  await guard();
  const id = str(form, "id");
  const m = await getMerchant(id);
  if (!m) redirect("/admin");
  const note = str(form, "note") || "Handled manually";
  await storeFor(m).resolveLedger(str(form, "pcPaymentId"), note);
  await storeFor(m).log("info", "Held item marked resolved", { pcPaymentId: str(form, "pcPaymentId"), note });
  back(id, "Marked as resolved.");
}

export async function pushInvoice(form: FormData) {
  await guard();
  const id = str(form, "id");
  const invoiceId = str(form, "invoiceId").replace(/\D/g, "");
  const m = await getMerchant(id);
  if (!m) redirect("/admin");
  if (!invoiceId) back(id, `Enter the ${systemName(m)} invoice id (the number in the invoice's web address).`, true);
  try {
    const r = await syncInvoice(depsFor(m), invoiceId);
    back(id, `Invoice ${invoiceId}: ${r.status}${r.reason ? ` (${r.reason})` : ""}.`, r.status === "needs_review");
  } catch (err) {
    if ((err as any)?.digest?.startsWith?.("NEXT_REDIRECT")) throw err;
    back(id, `Invoice ${invoiceId}: ${String(err)}`, true);
  }
}
