import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { APPROVER_ROLES, authorizationIntegrityHash, canApproveAuthorization, requestAuthorization } from "./authorization";
import { runWithSerializableRetry } from "./serializable-transaction";

export type PurchaseRequestItem = { productId: string; quantity: number; unitCost: number; taxRate?: number };

type RequestedPurchaseData = { purchaseId: string; branchId: string; supplierId: string; folio: string; employeeId: string; purchasedAt: string; items: PurchaseRequestItem[] };

const MAX_PURCHASE_FOLIO_LENGTH = 128;
const MAX_PURCHASE_IDENTIFIER_LENGTH = 128;
const MAX_PURCHASE_PRODUCT_ID_LENGTH = 128;
const MAX_PURCHASE_ITEMS = 100;
const MAX_PURCHASE_QUANTITY = 1_000_000;
const MAX_PURCHASE_UNIT_COST = 1_000_000_000;
const MAX_PURCHASE_TAX_RATE = 100;
const MAX_PURCHASED_AT_LENGTH = 64;
const PURCHASE_DECIMAL_SCALE = 4;
const MAX_INVENTORY_BALANCE = 99_999_999_999.9999;

function hasMaxDecimalScale(value: number) {
  const scaled = value * 10 ** PURCHASE_DECIMAL_SCALE;
  return Math.abs(scaled - Math.round(scaled)) <= 1e-9;
}

function sameDateValue(left: unknown, right: unknown) {
  if (left == null || right == null) return left == null && right == null;
  return left instanceof Date && right instanceof Date &&
    !Number.isNaN(left.getTime()) && !Number.isNaN(right.getTime()) &&
    left.getTime() === right.getTime();
}

function validateItems(items: PurchaseRequestItem[]) {
  if (!items.length) throw new Error("PURCHASE_ITEMS_REQUIRED");
  const productIds = new Set<string>();
  for (const item of items) {
    if (!Number.isFinite(item.quantity) || item.quantity <= 0 || !hasMaxDecimalScale(item.quantity)) throw new Error("PURCHASE_ITEM_INVALID");
    if (!Number.isFinite(item.unitCost) || item.unitCost < 0 || !hasMaxDecimalScale(item.unitCost)) throw new Error("PURCHASE_UNIT_COST_INVALID");
    if (item.taxRate !== undefined && (!Number.isFinite(item.taxRate) || item.taxRate < 0 || !hasMaxDecimalScale(item.taxRate))) throw new Error("PURCHASE_TAX_RATE_INVALID");
    if (productIds.has(item.productId)) throw new Error("PURCHASE_DUPLICATE_PRODUCT");
    productIds.add(item.productId);
  }
}
function validPurchaseIdentifier(value: unknown) { return typeof value === "string" && value.trim().length > 0 && value.length <= MAX_PURCHASE_IDENTIFIER_LENGTH; }
function validPurchaseItem(value: unknown): value is PurchaseRequestItem {
  if (!value || typeof value !== "object") return false;
  const item = value as { productId?: unknown; quantity?: unknown; unitCost?: unknown; taxRate?: unknown };
  if (typeof item.productId !== "string" || item.productId.trim().length === 0 || item.productId.length > MAX_PURCHASE_PRODUCT_ID_LENGTH) return false;
  if (typeof item.quantity !== "number" || !Number.isFinite(item.quantity) || item.quantity <= 0 || item.quantity > MAX_PURCHASE_QUANTITY || !hasMaxDecimalScale(item.quantity)) return false;
  if (typeof item.unitCost !== "number" || !Number.isFinite(item.unitCost) || item.unitCost < 0 || item.unitCost > MAX_PURCHASE_UNIT_COST || !hasMaxDecimalScale(item.unitCost)) return false;
  if (item.taxRate !== undefined && (typeof item.taxRate !== "number" || !Number.isFinite(item.taxRate) || item.taxRate < 0 || item.taxRate > MAX_PURCHASE_TAX_RATE || !hasMaxDecimalScale(item.taxRate))) return false;
  return true;
}
function validPurchasedAt(value: unknown): value is string { return typeof value === "string" && value.trim().length > 0 && value.length <= MAX_PURCHASED_AT_LENGTH && !Number.isNaN(new Date(value).getTime()); }
function validRequestedPurchaseData(value: unknown): value is RequestedPurchaseData {
  if (!value || typeof value !== "object") return false;
  const requested = value as { purchaseId?: unknown; branchId?: unknown; supplierId?: unknown; folio?: unknown; employeeId?: unknown; purchasedAt?: unknown; items?: unknown };
  if (!validPurchaseIdentifier(requested.purchaseId) || !validPurchaseIdentifier(requested.branchId) || !validPurchaseIdentifier(requested.supplierId) || !validPurchaseIdentifier(requested.employeeId)) return false;
  if (typeof requested.folio !== "string" || requested.folio.trim().length === 0 || requested.folio.length > MAX_PURCHASE_FOLIO_LENGTH) return false;
  if (!validPurchasedAt(requested.purchasedAt)) return false;
  if (!Array.isArray(requested.items) || requested.items.length === 0 || requested.items.length > MAX_PURCHASE_ITEMS) return false;
  return requested.items.every(validPurchaseItem);
}

export async function requestPurchaseReceipt(input: { branchId: string; requestedById: string; employeeId: string; supplierId: string; folio: string; reason: string; purchasedAt?: string | Date; items: PurchaseRequestItem[] }) {
  if (!input.reason.trim()) throw new Error("AUTHORIZATION_REASON_REQUIRED");
  if (!input.folio.trim()) throw new Error("PURCHASE_FOLIO_REQUIRED");
  validateItems(input.items);
  const [branch, requester, employee, supplier] = await Promise.all([
    prisma.branch.findUnique({ where: { id: input.branchId }, select: { organizationId: true } }),
    prisma.user.findUnique({ where: { id: input.requestedById }, select: { organizationId: true } }),
    prisma.employee.findUnique({ where: { id: input.employeeId }, select: { organizationId: true } }),
    prisma.supplier.findUnique({ where: { id: input.supplierId }, select: { organizationId: true } }),
  ]);
  if (!branch) throw new Error("BRANCH_NOT_FOUND");
  if (!requester || requester.organizationId !== branch.organizationId) throw new Error("REQUESTER_BRANCH_INVALID");
  if (!employee || employee.organizationId !== branch.organizationId) throw new Error("EMPLOYEE_BRANCH_INVALID");
  if (!supplier || supplier.organizationId !== branch.organizationId) throw new Error("SUPPLIER_BRANCH_INVALID");
  const productIds = [...new Set(input.items.map((item) => item.productId))];
  const products = await prisma.product.findMany({ where: { id: { in: productIds }, organizationId: branch.organizationId, status: "ACTIVE", branchProducts: { some: { branchId: input.branchId, isEnabled: true } } }, select: { id: true } });
  if (products.length !== productIds.length) throw new Error("PURCHASE_PRODUCT_INVALID");
  const purchaseId = randomUUID();
  const purchasedAt = input.purchasedAt ? new Date(input.purchasedAt) : new Date();
  if (Number.isNaN(purchasedAt.getTime())) throw new Error("PURCHASE_DATE_INVALID");
  return requestAuthorization({ organizationId: branch.organizationId, branchId: input.branchId, requestedById: input.requestedById, type: "OTHER", reason: input.reason.trim(), entityType: "Purchase", entityId: purchaseId, beforeData: null, requestedData: { purchaseId, branchId: input.branchId, supplierId: input.supplierId, folio: input.folio.trim(), employeeId: input.employeeId, purchasedAt: purchasedAt.toISOString(), items: input.items } });
}

export async function executeApprovedPurchaseReceipt(input: { requestId: string; executorId: string }) {
  if (!(await canApproveAuthorization(input.executorId))) throw new Error("AUTHORIZATION_APPROVER_REQUIRED");
  const authorization = await prisma.authorizationRequest.findUnique({ where: { id: input.requestId } });
  if (!authorization) throw new Error("AUTHORIZATION_NOT_FOUND");
  if (authorization.status !== "APPROVED") throw new Error("AUTHORIZATION_NOT_APPROVED");
  if (authorization.entityType !== "Purchase" || !authorization.entityId) throw new Error("AUTHORIZATION_ENTITY_INVALID");
  const requested = authorization.requestedData as RequestedPurchaseData | null;
  if (!validRequestedPurchaseData(requested)) throw new Error("AUTHORIZATION_TARGET_INVALID");
  if (requested.purchaseId !== authorization.entityId || requested.branchId !== authorization.branchId) throw new Error("AUTHORIZATION_TARGET_INVALID");
  validateItems(requested.items);
  const expectedIntegrityHash = authorizationIntegrityHash({ organizationId: authorization.organizationId, branchId: authorization.branchId ?? undefined, requestedById: authorization.requestedById, type: authorization.type, reason: authorization.reason, entityType: authorization.entityType, entityId: authorization.entityId ?? undefined, beforeData: authorization.beforeData, requestedData: authorization.requestedData });
  if (!authorization.integrityHash || authorization.integrityHash !== expectedIntegrityHash) throw new Error("AUTHORIZATION_INTEGRITY_VIOLATION");

  let observedApprovalTimestamp: number | undefined;
  let observedApprovalId: string | undefined;

  return runWithSerializableRetry(() => prisma.$transaction(async (tx) => {
    const currentAuthorization = await tx.authorizationRequest.findUnique({ where: { id: authorization.id } });
    if (!currentAuthorization) throw new Error("AUTHORIZATION_NOT_FOUND");
    if (currentAuthorization.status !== "APPROVED") throw new Error("AUTHORIZATION_NOT_APPROVED");
    if (currentAuthorization.organizationId !== authorization.organizationId || currentAuthorization.branchId !== authorization.branchId || currentAuthorization.requestedById !== authorization.requestedById || currentAuthorization.type !== authorization.type || currentAuthorization.reason !== authorization.reason || currentAuthorization.entityType !== authorization.entityType || currentAuthorization.entityId !== authorization.entityId || !sameDateValue(currentAuthorization.requestedAt, authorization.requestedAt) || !sameDateValue(currentAuthorization.resolvedAt, authorization.resolvedAt)) throw new Error("AUTHORIZATION_INTEGRITY_VIOLATION");
    const currentIntegrityHash = authorizationIntegrityHash({ organizationId: currentAuthorization.organizationId, branchId: currentAuthorization.branchId ?? undefined, requestedById: currentAuthorization.requestedById, type: currentAuthorization.type, reason: currentAuthorization.reason, entityType: currentAuthorization.entityType, entityId: currentAuthorization.entityId ?? undefined, beforeData: currentAuthorization.beforeData, requestedData: currentAuthorization.requestedData });
    if (!currentAuthorization.integrityHash || currentAuthorization.integrityHash !== currentIntegrityHash || currentAuthorization.integrityHash !== authorization.integrityHash) throw new Error("AUTHORIZATION_INTEGRITY_VIOLATION");
    const currentRequested = currentAuthorization.requestedData as RequestedPurchaseData | null;
    if (!validRequestedPurchaseData(currentRequested)) throw new Error("AUTHORIZATION_TARGET_INVALID");
    validateItems(currentRequested.items);

    const executor = await tx.user.findUnique({ where: { id: input.executorId }, select: { organizationId: true, status: true, branchAccess: { select: { branchId: true } }, roles: { select: { role: { select: { name: true } } } } } });
    if (!executor || executor.status === "INACTIVE") throw new Error("AUTHORIZATION_APPROVER_REQUIRED");
    if (!executor.roles.some(({ role }) => APPROVER_ROLES.has(role.name))) throw new Error("AUTHORIZATION_APPROVER_REQUIRED");
    if (executor.organizationId !== currentAuthorization.organizationId) throw new Error("AUTHORIZATION_SCOPE_FORBIDDEN");
    if (currentAuthorization.branchId && !executor.branchAccess.some(({ branchId }) => branchId === currentAuthorization.branchId)) throw new Error("AUTHORIZATION_SCOPE_FORBIDDEN");

    const approval = await tx.authorizationApproval.findFirst({ where: { authorizationRequestId: currentAuthorization.id }, orderBy: [{ approvedAt: "desc" }, { id: "desc" }], select: { id: true, approverId: true, decision: true, approvedAt: true } });
    if (!approval || typeof approval.id !== "string" || !approval.id.trim() || typeof approval.approverId !== "string" || !approval.approverId.trim() || approval.decision !== "APPROVED") throw new Error("AUTHORIZATION_INTEGRITY_VIOLATION");
    if (approval.approverId !== input.executorId) throw new Error("AUTHORIZATION_APPROVER_MISMATCH");
    const requester = await tx.user.findUnique({ where: { id: currentAuthorization.requestedById }, select: { organizationId: true } });
    if (!requester || requester.organizationId !== currentAuthorization.organizationId) throw new Error("AUTHORIZATION_REFERENCE_INTEGRITY_VIOLATION");
    if (!(currentAuthorization.requestedAt instanceof Date) || Number.isNaN(currentAuthorization.requestedAt.getTime())) throw new Error("AUTHORIZATION_INTEGRITY_VIOLATION");
    if (currentAuthorization.resolvedAt !== null && currentAuthorization.resolvedAt !== undefined && (!(currentAuthorization.resolvedAt instanceof Date) || Number.isNaN(currentAuthorization.resolvedAt.getTime()))) throw new Error("AUTHORIZATION_INTEGRITY_VIOLATION");
    if (!(approval.approvedAt instanceof Date) || Number.isNaN(approval.approvedAt.getTime())) throw new Error("AUTHORIZATION_INTEGRITY_VIOLATION");
    const currentApprovalTimestamp = approval.approvedAt.getTime();
    if ((observedApprovalTimestamp !== undefined && observedApprovalTimestamp !== currentApprovalTimestamp) || (observedApprovalId !== undefined && observedApprovalId !== approval.id)) throw new Error("AUTHORIZATION_INTEGRITY_VIOLATION");
    observedApprovalTimestamp = currentApprovalTimestamp;
    observedApprovalId = approval.id;
    const requestedAt = currentAuthorization.requestedAt.getTime();
    const resolvedAt = currentAuthorization.resolvedAt?.getTime();
    const approvedAt = approval.approvedAt.getTime();
    if (approvedAt < requestedAt || approvedAt > Date.now() || (resolvedAt !== undefined && approvedAt > resolvedAt)) throw new Error("AUTHORIZATION_INTEGRITY_VIOLATION");

    const existing = await tx.purchase.findUnique({ where: { id: currentRequested.purchaseId } });
    if (existing) throw new Error("PURCHASE_ALREADY_EXECUTED");
    const currentPurchasedAt = new Date(currentRequested.purchasedAt);
    if (Number.isNaN(currentPurchasedAt.getTime())) throw new Error("PURCHASE_DATE_INVALID");
    const currentFolio = currentRequested.folio.trim();
    if (!currentFolio) throw new Error("PURCHASE_FOLIO_REQUIRED");
    const [branch, supplier, employee] = await Promise.all([
      tx.branch.findUnique({ where: { id: currentAuthorization.branchId! }, select: { organizationId: true } }),
      tx.supplier.findUnique({ where: { id: currentRequested.supplierId }, select: { organizationId: true } }),
      tx.employee.findUnique({ where: { id: currentRequested.employeeId }, select: { organizationId: true } }),
    ]);
    if (!branch || branch.organizationId !== currentAuthorization.organizationId) throw new Error("AUTHORIZATION_REFERENCE_INTEGRITY_VIOLATION");
    if (!supplier || supplier.organizationId !== currentAuthorization.organizationId) throw new Error("AUTHORIZATION_REFERENCE_INTEGRITY_VIOLATION");
    if (!employee || employee.organizationId !== currentAuthorization.organizationId) throw new Error("AUTHORIZATION_REFERENCE_INTEGRITY_VIOLATION");
    const productIds = [...new Set(currentRequested.items.map((item) => item.productId))];
    const products = await tx.product.findMany({ where: { id: { in: productIds }, organizationId: currentAuthorization.organizationId, status: "ACTIVE", branchProducts: { some: { branchId: currentAuthorization.branchId!, isEnabled: true } } }, select: { id: true } });
    if (products.length !== productIds.length) throw new Error("PURCHASE_PRODUCT_INVALID");

    const inventoryProductIds = [...new Set(currentRequested.items.map((item) => item.productId))].sort();
    for (const productId of inventoryProductIds) {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${currentAuthorization.branchId}), hashtext(${productId}))`;
    }

    let purchase;
    try {
      purchase = await tx.purchase.create({ data: { id: currentRequested.purchaseId, branchId: currentAuthorization.branchId!, supplierId: currentRequested.supplierId, folio: currentFolio, purchasedAt: currentPurchasedAt, items: { create: currentRequested.items.map((item) => ({ productId: item.productId, quantity: item.quantity, unitCost: item.unitCost, taxRate: item.taxRate ?? null })) } } });
    } catch (error) {
      if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "P2002") {
        const meta = (error as { meta?: { target?: unknown } }).meta;
        const target = Array.isArray(meta?.target)
          ? meta.target.map(String)
          : typeof meta?.target === "string"
            ? [meta.target]
            : [];
        const normalizedTarget = target.join(" ").toLowerCase();
        if (
          target.includes("id") ||
          normalizedTarget.includes("purchase_pkey") ||
          normalizedTarget.includes("purchase_id_key")
        ) {
          throw new Error("PURCHASE_ALREADY_EXECUTED");
        }
        if (
          (target.includes("branchId") && target.includes("folio")) ||
          normalizedTarget.includes("branchid_folio") ||
          normalizedTarget.includes("purchase_branchid_folio_key")
        ) {
          throw new Error("PURCHASE_FOLIO_ALREADY_EXISTS");
        }
      }
      throw error;
    }
    for (const item of currentRequested.items) {
      const current = await tx.inventoryBalance.findUnique({ where: { branchId_productId: { branchId: currentAuthorization.branchId!, productId: item.productId } }, select: { quantity: true } });
      const previousQuantity = Number(current?.quantity ?? 0);
      if (!Number.isFinite(previousQuantity) || Math.abs(previousQuantity) > MAX_INVENTORY_BALANCE) throw new Error("PURCHASE_INVENTORY_INVALID");
      const newQuantity = previousQuantity + item.quantity;
      if (!Number.isFinite(newQuantity) || Math.abs(newQuantity) > MAX_INVENTORY_BALANCE) throw new Error("PURCHASE_INVENTORY_INVALID");
      await tx.inventoryBalance.upsert({ where: { branchId_productId: { branchId: currentAuthorization.branchId!, productId: item.productId } }, create: { branchId: currentAuthorization.branchId!, productId: item.productId, quantity: newQuantity }, update: { quantity: newQuantity } });
      await tx.inventoryMovement.create({ data: { branchId: currentAuthorization.branchId!, productId: item.productId, type: "PURCHASE", quantity: item.quantity, unitCost: item.unitCost, referenceType: "PURCHASE", referenceId: purchase.id, userId: input.executorId, employeeId: currentRequested.employeeId, occurredAt: currentPurchasedAt, notes: `Compra ${currentFolio}: ${currentAuthorization.reason}` } });
      await tx.productCost.create({ data: { productId: item.productId, cost: item.unitCost, source: `PURCHASE:${purchase.id}`, effectiveAt: currentPurchasedAt } });
    }
    await tx.auditLog.create({ data: { organizationId: currentAuthorization.organizationId, branchId: currentAuthorization.branchId, userId: input.executorId, action: "PURCHASE_RECEIVED", entityType: "Purchase", entityId: purchase.id, beforeData: { inventoryChanged: false }, afterData: { purchaseId: purchase.id, supplierId: currentRequested.supplierId, folio: currentFolio, employeeId: currentRequested.employeeId, items: currentRequested.items, authorizationRequestId: currentAuthorization.id, authorizationRequestedAt: currentAuthorization.requestedAt, authorizationResolvedAt: currentAuthorization.resolvedAt, approvalId: approval.id, approverId: approval.approverId, approvedAt: approval.approvedAt } } });
    return purchase;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }), { maxRetries: 3, baseDelayMs: 25 });
}
