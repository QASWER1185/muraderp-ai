import { icon } from "./icons.js";
import { listCustomers } from "./customer-api.js";
import { applyCustomerAdvance, createCustomerPayment, getCustomerPayment, listCustomerPayments, listReceivables } from "./payment-api.js";
import { getWorkspaceContext } from "./workspace-context.js";

const escapeHtml = (value) => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;");
const money = (value, currency = "PKR") => new Intl.NumberFormat("en-PK", { style: "currency", currency }).format(Number(value) || 0);
const methods = { CASH: "Cash", BANK_TRANSFER: "Bank transfer", CARD: "Card", CHEQUE: "Cheque", OTHER: "Other" };

export function paymentErrorMessage(error) {
  if (error?.status === 401) return "Sign in to use Customer Payments.";
  if (error?.status === 403) return error?.code === "ALLOCATION_DENIED" ? error.message : "You do not have permission to use Customer Payments in this workspace.";
  return error instanceof Error ? error.message : "Customer Payments could not be loaded.";
}

export function validateCustomerPaymentDraft(input, receivable) {
  const customerId = Number(input.customer_id ?? receivable?.customer_id);
  if ((input.invoice_id || input.customer_id == null) &&
      (!receivable || Number(input.invoice_id) !== receivable.invoice_id || customerId !== receivable.customer_id)) {
    throw new Error("Choose an authorized invoice.");
  }
  if (!Number.isSafeInteger(customerId) || customerId <= 0) throw new Error("Choose a customer.");
  if (receivable && !(receivable.outstanding > 0)) throw new Error("The selected invoice has no outstanding balance.");
  const amountText = String(input.amount ?? "").trim();
  const amount = Number(amountText);
  if (!amountText || !Number.isFinite(amount) || amount <= 0) throw new Error("Payment amount must be greater than zero.");
  const allocated = receivable ? (input.allocation_amount === "" || input.allocation_amount == null ? amount : Number(input.allocation_amount)) : 0;
  if (!Number.isFinite(allocated) || allocated < 0 || allocated > amount) throw new Error("Allocation cannot exceed the payment amount.");
  if (receivable && allocated > receivable.outstanding) throw new Error("Payment amount exceeds the invoice outstanding balance.");
  if (allocated < amount && ((receivable?.currency_code ?? "PKR") !== "PKR" ||
      [amount, allocated].some((value) => Math.abs(value * 100 - Math.round(value * 100)) > 0.000001))) {
    throw new Error("Advance receipts must be in PKR with at most two decimal places.");
  }
  const paymentDate = String(input.payment_date ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(paymentDate)) throw new Error("Payment date is required.");
  const method = String(input.payment_method ?? "");
  if (!Object.hasOwn(methods, method)) throw new Error("Choose a payment method.");
  const reference = String(input.reference_number ?? "").trim();
  const notes = String(input.notes ?? "").trim();
  if (reference.length > 120) throw new Error("Reference must be 120 characters or fewer.");
  if (notes.length > 2000) throw new Error("Notes must be 2000 characters or fewer.");
  return {
    customer_id: customerId, payment_date: paymentDate, amount,
    currency_code: receivable?.currency_code ?? "PKR", payment_method: method,
    allocations: receivable && allocated > 0 ? [{ invoice_id: receivable.invoice_id, amount: allocated }] : [],
    ...(reference ? { reference_number: reference } : {}),
    ...(notes ? { notes } : {}),
  };
}

export function receivableListMarkup(receivables) {
  if (!receivables.length) return `<div class="empty-state">${icon("receipt", 26)}<h2>No posted invoices</h2><p>Invoice balances for this branch will appear here.</p></div>`;
  return `<div class="invoice-list">${receivables.map((item) => `<div class="invoice-row"><span><strong>${escapeHtml(item.invoice_number)}</strong><small>${escapeHtml(item.customer_name)} · ${escapeHtml(item.status)}${item.advance_balance > 0 ? ` · Advance ${money(item.advance_balance)}` : ""}</small></span><span>${Number(item.outstanding)<0?'Customer credit:':'Outstanding'} <strong>${Number(item.outstanding)<0?`Rs ${Math.abs(Number(item.outstanding)).toLocaleString('en-PK',{maximumFractionDigits:2})}`:money(item.outstanding, item.currency_code)}</strong></span></div>`).join("")}</div>`;
}

export function paymentListMarkup(payments) {
  if (!payments.length) return `<div class="empty-state">${icon("wallet", 26)}<h2>No customer payments yet</h2><p>Recorded payments for this branch will appear here.</p></div>`;
  return `<div class="invoice-list">${payments.map((payment) => `<button class="invoice-row" type="button" data-payment-id="${escapeHtml(payment.id)}"><span><strong>${escapeHtml(payment.reference_number || `Payment #${payment.id}`)}</strong><small>${escapeHtml(payment.payment_date)} · Customer #${escapeHtml(payment.customer_id)} · ${escapeHtml(methods[payment.payment_method] ?? payment.payment_method)}</small></span><strong>${money(payment.amount, payment.currency_code)}</strong>${icon("chevron")}</button>`).join("")}</div>`;
}

export function paymentDetailMarkup({ payment, allocations }) {
  return `<div class="side-dialog-head"><div><p class="eyebrow">Customer payment</p><h2>${escapeHtml(payment.reference_number || `Payment #${payment.id}`)}</h2></div><button class="icon-button" type="button" data-payment-close aria-label="Close">${icon("close")}</button></div>
    <dl class="detail-list"><div><dt>Customer</dt><dd>#${escapeHtml(payment.customer_id)}</dd></div><div><dt>Receipt date</dt><dd>${escapeHtml(payment.payment_date)}</dd></div><div><dt>Payment method</dt><dd>${escapeHtml(methods[payment.payment_method] ?? payment.payment_method)}</dd></div><div><dt>Amount</dt><dd><strong>${money(payment.amount, payment.currency_code)}</strong></dd></div></dl>
    ${payment.currency_code === "PKR" && Number((payment.amount - allocations.reduce((sum, row) => sum + Number(row.amount), 0)).toFixed(2)) > 0
      ? `<p><strong>Advance available: ${money(payment.amount - allocations.reduce((sum, row) => sum + Number(row.amount), 0))}</strong></p>` : ""}
    <h3>Applied Invoices</h3><div class="invoice-detail-lines">${allocations.map((allocation) => `<div><span>${escapeHtml(allocation.invoice_number)} · Invoice #${escapeHtml(allocation.invoice_id)}</span><strong>${money(allocation.amount, payment.currency_code)}</strong></div>`).join("")}</div>${payment.notes ? `<p class="muted">${escapeHtml(payment.notes)}</p>` : ""}`;
}

export function mountPayments(container, options = {}) {
  const context = options.context ?? getWorkspaceContext(options.storage ?? globalThis.sessionStorage);
  let receivables = [];
  let editorInvoices = [];
  let customerRows = [];
  let editorRequest = 0;
  let payments = [];
  let nextCursor = null;
  let pendingDraft = null;
  let pendingKey = null;
  container.innerHTML = `<section class="page-heading"><div><p class="eyebrow">Finance</p><h1>Customer Payments</h1><p class="page-intro">Record customer receipts and apply advance balances to invoices.</p></div><button class="button primary" type="button" data-payment-new>+ New Customer Payment</button></section>
    <section class="surface"><div class="section-head"><h2>Invoice receivables</h2><button class="button secondary" type="button" data-payment-refresh>Refresh</button></div><div id="payment-receivables" aria-live="polite"></div></section>
    <section class="surface"><div class="section-head"><h2>Customer payment register</h2></div><div id="payment-results" aria-live="polite"></div><button class="button secondary" type="button" data-payment-next hidden>Load more</button></section>
    <dialog id="payment-detail" class="side-dialog"><div id="payment-detail-content"></div></dialog>
    <dialog id="payment-editor" class="invoice-dialog"><form id="payment-form"><div class="side-dialog-head"><div><p class="eyebrow">Customer receivable</p><h2>New Customer Payment</h2></div><button class="icon-button" type="button" data-payment-editor-close aria-label="Close">${icon("close")}</button></div><p class="muted">Choose a customer to record an advance, or select an invoice to allocate all or part of a receipt.</p>
      <label>Customer<select name="customer_id" required><option value="">Choose customer</option></select></label>
      <label>Invoice (optional)<select name="invoice_id"><option value="">Advance payment</option></select></label><p id="payment-invoice-summary" class="muted"></p>
      <label id="payment-allocation" hidden>Amount to allocate<input name="allocation_amount" type="number" min="0" step="any" placeholder="Full receipt amount"></label>
      <label id="payment-apply-advance" hidden><input name="apply_advance" type="checkbox"> Apply available advance</label>
      <div class="invoice-entry-meta"><label>Payment date<input name="payment_date" type="date" required></label><label>Amount<input name="amount" type="number" min="0.000001" step="any" required></label><label>Payment method<select name="payment_method" required><option value="CASH">Cash</option><option value="BANK_TRANSFER">Bank transfer</option><option value="CARD">Card</option><option value="CHEQUE">Cheque</option><option value="OTHER">Other</option></select></label><label>Reference (optional)<input name="reference_number" maxlength="120"></label></div>
      <label>Notes<textarea name="notes" maxlength="2000"></textarea></label><p id="payment-form-result" class="form-message" role="alert" hidden></p><div id="payment-review" hidden></div><div class="dialog-actions"><button class="button secondary" type="button" data-payment-editor-close>Cancel</button><button class="button primary" type="submit" id="payment-action">Review Payment</button></div></form></dialog>`;
  const receivableResults = container.querySelector("#payment-receivables");
  const results = container.querySelector("#payment-results");
  const next = container.querySelector("[data-payment-next]");
  const detail = container.querySelector("#payment-detail");
  const editor = container.querySelector("#payment-editor");
  const form = container.querySelector("#payment-form");
  const message = container.querySelector("#payment-form-result");
  const review = container.querySelector("#payment-review");
  const action = container.querySelector("#payment-action");
  const field = (name) => form.elements.namedItem(name);
  const showError = (error) => { message.textContent = paymentErrorMessage(error); message.hidden = false; };
  const resetReview = () => { pendingDraft = null; pendingKey = null; review.hidden = true; action.textContent = "Review Payment"; };

  async function load(append = false) {
    if (!context) {
      receivableResults.innerHTML = `<div class="empty-state"><h2>Choose your workspace</h2><p>Choose an authorized business and branch to view customer payments.</p><button class="button secondary" type="button" data-open-workspace>Choose workspace</button></div>`;
      results.replaceChildren();
      return;
    }
    if (!append) {
      receivableResults.innerHTML = `<div class="loading-state">Loading invoice balances...</div>`;
      results.innerHTML = `<div class="loading-state">Loading customer payments...</div>`;
    }
    try {
      const [invoicePage, paymentPage] = await Promise.all([
        listReceivables(context), listCustomerPayments(context, { cursor: append ? nextCursor : undefined }),
      ]);
      receivables = invoicePage.data ?? [];
      payments = append ? [...payments, ...(paymentPage.data ?? [])] : paymentPage.data ?? [];
      nextCursor = paymentPage.next_cursor;
      receivableResults.innerHTML = receivableListMarkup(receivables) + (invoicePage.advances ?? []).map((item) =>
        `<div class="invoice-row"><span>${escapeHtml(item.customer_name || `Customer #${item.customer_id}`)}</span><strong>Advance ${money(item.advance_balance)}</strong></div>`).join("");
      results.innerHTML = paymentListMarkup(payments);
      next.hidden = nextCursor == null;
    } catch (error) {
      const markup = `<div class="empty-state error-state"><h2>Customer Payments unavailable</h2><p>${escapeHtml(paymentErrorMessage(error))}</p></div>`;
      receivableResults.innerHTML = markup;
      results.replaceChildren();
    }
  }

  async function openDetail(id) {
    detail.querySelector("#payment-detail-content").innerHTML = `<div class="loading-state">Loading payment...</div>`;
    if (!detail.open) detail.showModal();
    try {
      const response = await getCustomerPayment(context, id);
      detail.querySelector("#payment-detail-content").innerHTML = paymentDetailMarkup(response.data);
    } catch (error) {
      detail.querySelector("#payment-detail-content").innerHTML = `<div class="side-dialog-head"><h2>Payment unavailable</h2><button class="icon-button" type="button" data-payment-close aria-label="Close">${icon("close")}</button></div><p>${escapeHtml(paymentErrorMessage(error))}</p>`;
    }
  }

  const selectedInvoice = () => editorInvoices.find((item) => item.invoice_id === Number(field("invoice_id").value));
  const summary = container.querySelector("#payment-invoice-summary");
  const allocation = container.querySelector("#payment-allocation");
  const advanceOption = container.querySelector("#payment-apply-advance");

  function updateInvoiceFields(resetAmount = false) {
    const selected = selectedInvoice();
    const applying = field("apply_advance").checked;
    allocation.hidden = !selected || applying;
    advanceOption.hidden = !(selected?.advance_balance > 0);
    field("payment_date").parentElement.hidden = applying;
    field("payment_method").parentElement.hidden = applying;
    field("reference_number").parentElement.hidden = applying;
    field("notes").parentElement.hidden = applying;
    field("payment_date").required = !applying;
    summary.textContent = selected
      ? `${money(selected.outstanding, selected.currency_code)} outstanding · ${money(selected.advance_balance)} available advance`
      : "The receipt will be recorded as an advance payment.";
    if (resetAmount) {
      field("allocation_amount").value = "";
      field("amount").value = selected ? String(applying ? Math.min(selected.outstanding, selected.advance_balance) : selected.outstanding) : "";
    }
  }

  function showInvoices(rows, prefill) {
    editorInvoices = rows.filter((item) => item.outstanding > 0);
    field("invoice_id").innerHTML = `<option value="">Advance payment</option>${editorInvoices.map((item) =>
      `<option value="${escapeHtml(item.invoice_id)}">${escapeHtml(item.invoice_number)} · ${money(item.outstanding, item.currency_code)} outstanding</option>`).join("")}`;
    if (prefill && editorInvoices.some((item) => item.invoice_id === prefill)) field("invoice_id").value = String(prefill);
    field("apply_advance").checked = false;
    updateInvoiceFields(true);
  }

  async function openEditor(prefillInvoiceId = null) {
    if (!context) { globalThis.dispatchEvent(new CustomEvent("muraderp:open-workspace")); return; }
    const requestId = ++editorRequest;
    form.reset(); resetReview(); message.hidden = true;
    field("payment_date").value = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Karachi" }).format(new Date());
    showInvoices([]);
    field("customer_id").innerHTML = '<option value="">Choose customer</option>';
    editor.showModal();
    action.disabled = true;
    summary.textContent = "Loading customers and invoice balances...";
    try {
      const customerList = [];
      let cursor;
      do {
        const page = await listCustomers(context, { limit: 100, cursor });
        customerList.push(...(page.data ?? []));
        cursor = page.next_cursor;
      } while (cursor != null);
      const invoicePage = prefillInvoiceId == null ? null : await listReceivables(context, { invoiceId: prefillInvoiceId });
      if (requestId !== editorRequest || !editor.open) return;
      customerRows = customerList;
      field("customer_id").innerHTML = `<option value="">Choose customer</option>${customerRows.map((customer) =>
        `<option value="${escapeHtml(customer.id)}">${escapeHtml(customer.name)}</option>`).join("")}`;
      if (invoicePage?.data?.length) field("customer_id").value = String(invoicePage.data[0].customer_id);
      showInvoices(invoicePage?.data ?? [], prefillInvoiceId);
      field(prefillInvoiceId ? "amount" : "customer_id").focus();
    } catch (error) { showError(error); }
    finally { if (requestId === editorRequest) action.disabled = false; }
  }

  form.addEventListener("input", resetReview);
  form.addEventListener("change", async (event) => {
    resetReview();
    if (event.target.name === "customer_id") {
      const requestId = ++editorRequest;
      showInvoices([]);
      const customerId = Number(field("customer_id").value);
      if (!customerId) { action.disabled = false; return; }
      action.disabled = true;
      try {
        const rows = [];
        let cursor;
        do {
          const page = await listReceivables(context, { customerId, cursor });
          rows.push(...(page.data ?? []));
          cursor = page.next_cursor;
        } while (cursor != null);
        if (requestId === editorRequest) showInvoices(rows);
      } catch (error) { if (requestId === editorRequest) showError(error); }
      finally { if (requestId === editorRequest) action.disabled = false; }
    }
    if (event.target.name === "invoice_id") field("apply_advance").checked = false;
    if (event.target.name === "invoice_id" || event.target.name === "apply_advance") updateInvoiceFields(true);
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault(); message.hidden = true;
    if (action.disabled) return;
    if (!pendingDraft) {
      try {
        const selected = selectedInvoice();
        const applying = field("apply_advance").checked;
        if (applying) {
          const amount = Number(field("amount").value);
          if (!(amount > 0 && amount <= Math.min(selected?.advance_balance, selected?.outstanding)) ||
              Math.abs(amount * 100 - Math.round(amount * 100)) > 0.000001) {
            throw new Error("Enter a valid amount within the available advance and invoice balance.");
          }
          pendingDraft = { apply: true, invoice_id: selected.invoice_id, amount };
        } else {
          pendingDraft = validateCustomerPaymentDraft({
            customer_id: field("customer_id").value, invoice_id: field("invoice_id").value,
            allocation_amount: field("allocation_amount").value, payment_date: field("payment_date").value,
            amount: field("amount").value, payment_method: field("payment_method").value,
            reference_number: field("reference_number").value, notes: field("notes").value,
          }, selected);
        }
        const customer = customerRows.find((item) => item.id === Number(field("customer_id").value));
        const remainder = pendingDraft.amount - (pendingDraft.allocations?.[0]?.amount ?? 0);
        review.innerHTML = applying
          ? `<strong>Review advance application</strong><p>Apply ${money(pendingDraft.amount)} to ${escapeHtml(selected.invoice_number)}.</p>`
          : `<strong>Review before posting</strong><p>${escapeHtml(customer?.name)} · ${money(pendingDraft.amount, pendingDraft.currency_code)} via ${escapeHtml(methods[pendingDraft.payment_method])}.</p>${selected && pendingDraft.allocations.length ? `<p>Allocated to ${escapeHtml(selected.invoice_number)}: ${money(pendingDraft.allocations[0].amount, pendingDraft.currency_code)}</p>` : ""}${remainder > 0 ? `<p>Advance payment: ${money(remainder)}</p>` : ""}`;
        review.hidden = false; action.textContent = applying ? "Apply Advance" : "Post Customer Payment"; pendingKey = globalThis.crypto.randomUUID();
      } catch (error) { showError(error); }
      return;
    }
    action.disabled = true;
    try {
      if (pendingDraft.apply) {
        await applyCustomerAdvance(context, { invoice_id: pendingDraft.invoice_id, amount: pendingDraft.amount }, pendingKey);
        editor.close();
        await load();
        return;
      }
      const response = await createCustomerPayment(context, pendingDraft, pendingKey);
      editor.close();
      await load();
      await openDetail(response.data.payment.id);
    } catch (error) { showError(error); }
    finally { action.disabled = false; }
  });

  container.addEventListener("click", (event) => {
    if (event.target.closest("[data-open-workspace]")) globalThis.dispatchEvent(new CustomEvent("muraderp:open-workspace"));
    if (event.target.closest("[data-payment-refresh]")) void load();
    if (event.target.closest("[data-payment-next]") && nextCursor != null) void load(true);
    if (event.target.closest("[data-payment-new]")) void openEditor();
    if (event.target.closest("[data-payment-close]")) detail.close();
    if (event.target.closest("[data-payment-editor-close]")) editor.close();
    const row = event.target.closest("[data-payment-id]");
    if (row) void openDetail(Number(row.dataset.paymentId));
  });
  void load();
  if (options.sourceInvoiceId) void openEditor(Number(options.sourceInvoiceId));
  else if (options.paymentId) void openDetail(Number(options.paymentId));
}
