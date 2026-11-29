import { Router, type Request, type RequestHandler } from "express";
import { z } from "zod";
import type { PermissionCode } from "../auth/authorization.types.js";
import { createServiceRoleAuthorizationGateway } from "../auth/supabase-authorization.gateway.js";
import { TenantAccessService } from "../auth/tenant-access.service.js";
import { env } from "../config/env.js";
import { ApiError } from "../errors/api-error.js";
import { createCopilotAuth } from "../middleware/copilot-auth.js";
import {
  readCustomerAdvance,
  SupabaseCustomerPaymentBrowserRepository,
  type CustomerPaymentBrowserRepository,
} from "../repositories/customer-payment-browser.repository.js";
import { normalizeServicePrincipalId } from "../security/service-principal.js";
import { SupabaseCustomerPaymentService, type CustomerPaymentInput, type CustomerPaymentService } from "../services/customer-payment.service.js";
import { authoritativeRequestFingerprint, requireAuthoritativeTransactionIdentity } from "./authoritative-transaction-context.js";
import { normalizedPaymentForFingerprint, browserPaymentSchema } from "./customer-payment.routes.js";

const id = z.coerce.number().int().positive();
const page = z.object({ cursor: id.optional(), limit: z.coerce.number().int().min(1).max(100).default(50) });
const operation = "customer-payment.create" as const;

export interface CustomerPaymentBrowserOptions {
  repository?: CustomerPaymentBrowserRepository | undefined;
  readAdvance?: typeof readCustomerAdvance | undefined;
  service?: CustomerPaymentService | undefined;
  tenantAuthorizer?: Pick<TenantAccessService, "assertAuthorized"> | undefined;
  authenticate?: RequestHandler | undefined;
  internalApiToken?: string | undefined;
  servicePrincipalId?: string | undefined;
}

function identityFor(request: Request) {
  if (!request.browserPrincipal) {
    const identity = requireAuthoritativeTransactionIdentity(request);
    return { userId: identity.actorUserId, organizationId: identity.organizationId, branchId: identity.branchId };
  }
  const origin = request.header("Origin");
  const fetchSite = request.header("Sec-Fetch-Site");
  const originHost = origin && URL.canParse(origin) ? new URL(origin).host : null;
  const forwardedHost = request.header("X-Forwarded-Host")?.trim();
  const sameHost = originHost === request.get("host");
  const sameProxiedHost = fetchSite === "same-origin" && originHost === forwardedHost;
  if (fetchSite === "cross-site" || (origin && (!originHost || (!sameHost && !sameProxiedHost)))) {
    throw new ApiError(403, "FORBIDDEN", "Same-origin request required");
  }
  const actor = request.header("X-Actor-User-Id")?.trim();
  if (actor && actor !== request.browserPrincipal.userId) throw new ApiError(403, "FORBIDDEN", "Actor does not match authenticated session");
  return {
    userId: request.browserPrincipal.userId,
    organizationId: z.string().uuid().parse(request.header("X-Organization-Id")),
    branchId: z.string().uuid().parse(request.header("X-Branch-Id")),
  };
}

export function createCustomerPaymentBrowserRouter(options: CustomerPaymentBrowserOptions = {}): Router {
  const router = Router();
  const repository = options.repository ?? new SupabaseCustomerPaymentBrowserRepository();
  const service = options.service ?? new SupabaseCustomerPaymentService();
  const authenticate = options.authenticate ?? createCopilotAuth(options.internalApiToken, options.servicePrincipalId);
  let authorizer = options.tenantAuthorizer;
  router.use(authenticate);

  async function authorize(request: Request, permission: PermissionCode) {
    const identity = identityFor(request);
    authorizer ??= new TenantAccessService(createServiceRoleAuthorizationGateway());
    await authorizer.assertAuthorized(
      { userId: identity.userId, organizationId: identity.organizationId }, permission,
      { kind: "branch", branchId: identity.branchId },
    );
    return identity;
  }

  router.get("/receivables", async (request, response) => {
    const identity = await authorize(request, "payments.create");
    const query = page.parse(request.query);
    response.setHeader("Cache-Control", "no-store");
    const invoiceId = id.optional().parse(request.query.invoice_id);
    const customerId = id.optional().parse(request.query.customer_id);
    const filter = customerId === undefined && invoiceId === undefined ? undefined : {
      ...(customerId === undefined ? {} : { customerId }), ...(invoiceId === undefined ? {} : { invoiceIds: [invoiceId] }),
    };
    const receivables = await repository.listReceivables(identity.organizationId, identity.branchId, query.limit, query.cursor, filter);
    const readAdvance = options.readAdvance ?? (options.repository ? undefined : readCustomerAdvance);
    if (!readAdvance) { response.json(receivables); return; }
    const advances = await readAdvance(identity.organizationId, identity.branchId, customerId);
    const balances = new Map(advances.balances.map((entry) => [entry.customer_id, entry.advance_balance]));
    response.json({
      ...receivables,
      data: receivables.data.map((row) => ({ ...row, advance_balance: row.currency_code === "PKR" ? (balances.get(row.customer_id) ?? 0) : 0 })),
      advances: advances.balances,
    });
  });

  router.get("/", async (request, response) => {
    const identity = await authorize(request, "payments.create");
    const query = page.parse(request.query);
    response.setHeader("Cache-Control", "no-store");
    response.json(await repository.listPayments(identity.organizationId, identity.branchId, query.limit, query.cursor));
  });

  router.get("/:id", async (request, response) => {
    const identity = await authorize(request, "payments.create");
    const found = await repository.getPayment(identity.organizationId, identity.branchId, id.parse(request.params.id));
    if (!found) throw new ApiError(404, "NOT_FOUND", "Customer payment was not found");
    response.setHeader("Cache-Control", "no-store");
    response.json({ data: found });
  });

  router.post("/apply-advance", async (request, response) => {
    const identity = await authorize(request, "payments.create");
    const key = request.header("Idempotency-Key")?.trim();
    if (!key || key.length > 255) throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "A valid Idempotency-Key is required");
    const input = z.strictObject({ invoice_id: id, amount: z.number().finite().positive() }).parse(request.body);
    const principal = normalizeServicePrincipalId(options.servicePrincipalId ?? env.INTERNAL_API_PRINCIPAL_ID);
    if (!principal) throw new ApiError(503, "ERP_NOT_CONFIGURED", "Customer payment service principal is not configured");
    const result = await new SupabaseCustomerPaymentService().applyAdvance(
      { invoiceId: input.invoice_id, amount: input.amount, key },
      { ...identity, actorUserId: identity.userId, servicePrincipalId: principal },
    );
    response.setHeader("Cache-Control", "no-store");
    response.json({ data: result });
  });

  router.post("/", async (request, response) => {
    const identity = await authorize(request, "payments.create");
    const key = request.header("Idempotency-Key")?.trim();
    if (!key || key.length > 255) throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "A valid Idempotency-Key is required");
    const input = normalizedPaymentForFingerprint(browserPaymentSchema.parse(request.body) as CustomerPaymentInput);
    const invoiceIds = [...new Set(input.allocations.map((allocation) => allocation.invoice_id))];
    const invoices = invoiceIds.length
      ? await repository.allocationInvoices(identity.organizationId, identity.branchId, invoiceIds)
      : [];
    if (invoices.length !== invoiceIds.length || invoices.some((invoice) => invoice.customer_id !== input.customer_id)) {
      throw new ApiError(403, "ALLOCATION_DENIED", "An invoice is outside this customer or workspace");
    }
    if (invoices.some((invoice) => invoice.currency_code.toUpperCase() !== input.currency_code)) {
      throw new ApiError(400, "CURRENCY_MISMATCH", "Payment currency must match each invoice currency");
    }
    const principal = normalizeServicePrincipalId(options.servicePrincipalId ?? env.INTERNAL_API_PRINCIPAL_ID);
    if (!principal) throw new ApiError(503, "ERP_NOT_CONFIGURED", "Customer payment service principal is not configured");
    const transactionIdentity = {
      organizationId: identity.organizationId, branchId: identity.branchId,
      actorUserId: identity.userId, servicePrincipalId: principal,
    };
    const result = await service.recordPayment(input, {
      ...transactionIdentity, operation, idempotencyKey: key,
      requestFingerprint: authoritativeRequestFingerprint(transactionIdentity, operation, input),
    });
    response.setHeader("Cache-Control", "no-store");
    response.status(201).json({ data: result });
  });
  return router;
}
