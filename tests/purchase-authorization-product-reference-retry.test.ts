import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("../src/lib/prisma", () => ({
  prisma: {
    authorizationRequest: { findUnique: vi.fn() },
    user: { findUnique: vi.fn() },
    authorizationApproval: { findFirst: vi.fn() },
    purchase: { findUnique: vi.fn(), create: vi.fn() },
    branch: { findUnique: vi.fn() },
    supplier: { findUnique: vi.fn() },
    employee: { findUnique: vi.fn() },
    product: { findMany: vi.fn() },
    inventoryBalance: { findUnique: vi.fn(), upsert: vi.fn() },
    inventoryMovement: { create: vi.fn() },
    productCost: { create: vi.fn() },
    auditLog: { create: vi.fn() },
    $transaction: vi.fn(),
  },
}));

vi.mock("../src/core/authorization", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/authorization")>();
  return {
    ...actual,
    canApproveAuthorization: vi.fn().mockResolvedValue(true),
    authorizationIntegrityHash: vi.fn().mockReturnValue("test-integrity-hash"),
  };
});

import { prisma } from "../src/lib/prisma";
import { executeApprovedPurchaseReceipt } from "../src/core/purchases";

const db = prisma as any;
const requestedAt = new Date("2026-09-29T10:00:00.000Z");
const approvedAt = new Date("2026-09-29T10:04:00.000Z");

function authorization() {
  return {
    id: "auth-1", organizationId: "org-1", branchId: "branch-1", requestedById: "requester-1",
    status: "APPROVED", type: "OTHER", reason: "Resurtido autorizado", entityType: "Purchase", entityId: "purchase-1",
    beforeData: null, requestedAt, resolvedAt: new Date("2026-09-29T10:05:00.000Z"), integrityHash: "test-integrity-hash",
    requestedData: { purchaseId: "purchase-1", branchId: "branch-1", supplierId: "supplier-1", folio: "FAC-523", employeeId: "emp-1", purchasedAt: requestedAt.toISOString(), items: [{ productId: "product-1", quantity: 10, unitCost: 25, taxRate: 16 }] },
  };
}

function tx() {
  return {
    $queryRaw: vi.fn().mockResolvedValue([]),
    authorizationRequest: { findUnique: vi.fn().mockResolvedValue(authorization()) },
    user: { findUnique: vi.fn().mockResolvedValue({ status: "ACTIVE", organizationId: "org-1", branchAccess: [{ branchId: "branch-1" }], roles: [{ role: { name: "GERENTE" } }] }) },
    authorizationApproval: { findFirst: vi.fn().mockResolvedValue({ id: "approval-1", approverId: "manager-1", decision: "APPROVED", approvedAt }) },
    purchase: { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn() },
    branch: { findUnique: vi.fn().mockResolvedValue({ organizationId: "org-1" }) },
    supplier: { findUnique: vi.fn().mockResolvedValue({ organizationId: "org-1" }) },
    employee: { findUnique: vi.fn().mockResolvedValue({ organizationId: "org-1" }) },
    product: { findMany: vi.fn().mockResolvedValue([{ id: "product-1", organizationId: "org-1" }]) },
    inventoryBalance: { findUnique: vi.fn().mockResolvedValue({ quantity: 5 }), upsert: vi.fn() },
    inventoryMovement: { create: vi.fn() },
    productCost: { create: vi.fn() },
    auditLog: { create: vi.fn() },
  };
}

const serializationConflict = Object.assign(new Error("Transaction failed due to a write conflict or a deadlock. Please retry this transaction"), { code: "P2034" });

beforeEach(() => vi.clearAllMocks());

describe("purchase authorization product reference integrity across serializable retries", () => {
  it("rejects a retry when an authorization product changes organization", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    transaction.product.findMany
      .mockResolvedValueOnce([{ id: "product-1", organizationId: "org-1" }])
      .mockResolvedValueOnce([]);
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" })).rejects.toThrow("PURCHASE_PRODUCT_INVALID");
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.product.findMany).toHaveBeenCalledTimes(2);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects a retry when the product is no longer enabled or assigned to the purchase branch", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    transaction.product.findMany
      .mockResolvedValueOnce([{ id: "product-1", organizationId: "org-1" }])
      .mockResolvedValueOnce([]);
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" })).rejects.toThrow("PURCHASE_PRODUCT_INVALID");

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.product.findMany).toHaveBeenCalledTimes(2);
    for (const [call] of transaction.product.findMany.mock.calls) {
      expect(call).toEqual(expect.objectContaining({
        where: {
          id: { in: ["product-1"] },
          organizationId: "org-1",
          status: "ACTIVE",
          branchProducts: { some: { branchId: "branch-1", isEnabled: true } },
        },
        select: { id: true },
      }));
    }
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects a retry when a product becomes inactive before purchase receipt", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    // The first query finds an active product. The second excludes it after
    // its global status changes to INACTIVE, even if its branch stays enabled.
    transaction.product.findMany
      .mockResolvedValueOnce([{ id: "product-1" }])
      .mockResolvedValueOnce([]);
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" }))
      .rejects.toThrow("PURCHASE_PRODUCT_INVALID");

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.product.findMany).toHaveBeenCalledTimes(2);
    for (const [query] of transaction.product.findMany.mock.calls) {
      expect(query).toEqual({
        where: {
          id: { in: ["product-1"] },
          organizationId: "org-1",
          status: "ACTIVE",
          branchProducts: { some: { branchId: "branch-1", isEnabled: true } },
        },
        select: { id: true },
      });
    }
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.findUnique).not.toHaveBeenCalled();
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects a retry when a product is archived before purchase receipt", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    // An archived product must no longer match the ACTIVE filter, even if
    // the product remains assigned and enabled at this branch.
    transaction.product.findMany
      .mockResolvedValueOnce([{ id: "product-1" }])
      .mockResolvedValueOnce([]);
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" }))
      .rejects.toThrow("PURCHASE_PRODUCT_INVALID");

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.product.findMany).toHaveBeenCalledTimes(2);
    for (const [query] of transaction.product.findMany.mock.calls) {
      expect(query.where).toEqual({
        id: { in: ["product-1"] },
        organizationId: "org-1",
        status: "ACTIVE",
        branchProducts: { some: { branchId: "branch-1", isEnabled: true } },
      });
    }
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.findUnique).not.toHaveBeenCalled();
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

});
