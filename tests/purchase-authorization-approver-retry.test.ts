import { beforeEach, describe, expect, it, vi } from "vitest";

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
    authorizationIntegrityHash: vi.fn((input: any) => {
      const item = input?.requestedData?.items?.[0];
      return item?.unitCost === 99 || item?.quantity === 20 || item?.taxRate === 20 ? "changed-integrity-hash" : "test-integrity-hash";
    })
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
    product: { findMany: vi.fn().mockResolvedValue([{ id: "product-1" }]) },
    inventoryBalance: { findUnique: vi.fn().mockResolvedValue({ quantity: 5 }), upsert: vi.fn() },
    inventoryMovement: { create: vi.fn() },
    productCost: { create: vi.fn() },
    auditLog: { create: vi.fn() },
  };
}

const serializationConflict = Object.assign(new Error("Transaction failed due to a write conflict or a deadlock. Please retry this transaction"), { code: "P2034" });

beforeEach(() => vi.clearAllMocks());

describe("purchase authorization approver revalidation across serializable retries", () => {
  it("rejects execution when the executor is not the recorded approver", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    db.$transaction.mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-2" })).rejects.toThrow("AUTHORIZATION_APPROVER_MISMATCH");
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(transaction.authorizationApproval.findFirst).toHaveBeenCalledTimes(1);
    expect(transaction.purchase.create).not.toHaveBeenCalled();
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects a retry when the executor becomes inactive", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    let executorLookupCount = 0;
    transaction.user.findUnique.mockImplementation(async ({ where }: any) => {
      if (where.id === "requester-1") return { organizationId: "org-1" };
      executorLookupCount += 1;
      return executorLookupCount === 1
        ? { status: "ACTIVE", organizationId: "org-1", branchAccess: [{ branchId: "branch-1" }], roles: [{ role: { name: "GERENTE" } }] }
        : { status: "INACTIVE", organizationId: "org-1", branchAccess: [{ branchId: "branch-1" }], roles: [{ role: { name: "GERENTE" } }] };
    });
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" })).rejects.toThrow("AUTHORIZATION_APPROVER_REQUIRED");
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.user.findUnique).toHaveBeenCalledTimes(3);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects a retry when the recorded approver changes", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    transaction.authorizationApproval.findFirst
      .mockResolvedValueOnce({ id: "approval-1", approverId: "manager-1", decision: "APPROVED", approvedAt })
      .mockResolvedValueOnce({ id: "approval-2", approverId: "manager-2", decision: "APPROVED", approvedAt });
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" })).rejects.toThrow("AUTHORIZATION_APPROVER_MISMATCH");
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.authorizationApproval.findFirst).toHaveBeenCalledTimes(2);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects a retry when the executor loses its approver role", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    let executorLookupCount = 0;
    transaction.user.findUnique.mockImplementation(async ({ where }: any) => {
      if (where.id === "requester-1") return { organizationId: "org-1" };
      executorLookupCount += 1;
      return executorLookupCount === 1
        ? { status: "ACTIVE", organizationId: "org-1", branchAccess: [{ branchId: "branch-1" }], roles: [{ role: { name: "GERENTE" } }] }
        : { status: "ACTIVE", organizationId: "org-1", branchAccess: [{ branchId: "branch-1" }], roles: [{ role: { name: "CAJERO" } }] };
    });
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" })).rejects.toThrow("AUTHORIZATION_APPROVER_REQUIRED");
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.user.findUnique).toHaveBeenCalledTimes(3);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects a retry when the executor organization changes", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    let executorLookupCount = 0;
    transaction.user.findUnique.mockImplementation(async ({ where }: any) => {
      if (where.id === "requester-1") return { organizationId: "org-1" };
      executorLookupCount += 1;
      return executorLookupCount === 1
        ? { status: "ACTIVE", organizationId: "org-1", branchAccess: [{ branchId: "branch-1" }], roles: [{ role: { name: "GERENTE" } }] }
        : { status: "ACTIVE", organizationId: "org-2", branchAccess: [{ branchId: "branch-1" }], roles: [{ role: { name: "GERENTE" } }] };
    });
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" })).rejects.toThrow("AUTHORIZATION_SCOPE_FORBIDDEN");
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.user.findUnique).toHaveBeenCalledTimes(3);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects a retry when the executor loses branch access", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    let executorLookupCount = 0;
    transaction.user.findUnique.mockImplementation(async ({ where }: any) => {
      if (where.id === "requester-1") return { organizationId: "org-1" };
      executorLookupCount += 1;
      return executorLookupCount === 1
        ? { status: "ACTIVE", organizationId: "org-1", branchAccess: [{ branchId: "branch-1" }], roles: [{ role: { name: "GERENTE" } }] }
        : { status: "ACTIVE", organizationId: "org-1", branchAccess: [], roles: [{ role: { name: "GERENTE" } }] };
    });
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" })).rejects.toThrow("AUTHORIZATION_SCOPE_FORBIDDEN");
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.user.findUnique).toHaveBeenCalledTimes(3);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects a retry when executor access is reassigned to another branch", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    let executorLookupCount = 0;
    transaction.user.findUnique.mockImplementation(async ({ where }: any) => {
      if (where.id === "requester-1") return { organizationId: "org-1" };
      executorLookupCount += 1;
      return executorLookupCount === 1
        ? { status: "ACTIVE", organizationId: "org-1", branchAccess: [{ branchId: "branch-1" }], roles: [{ role: { name: "GERENTE" } }] }
        : { status: "ACTIVE", organizationId: "org-1", branchAccess: [{ branchId: "branch-2" }], roles: [{ role: { name: "GERENTE" } }] };
    });
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" })).rejects.toThrow("AUTHORIZATION_SCOPE_FORBIDDEN");
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.user.findUnique).toHaveBeenCalledTimes(3);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects a retry when the recorded approval is revoked", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    transaction.authorizationApproval.findFirst
      .mockResolvedValueOnce({ id: "approval-1", approverId: "manager-1", decision: "APPROVED", approvedAt })
      .mockResolvedValueOnce({ id: "approval-1", approverId: "manager-1", decision: "REJECTED", approvedAt });
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" })).rejects.toThrow("AUTHORIZATION_INTEGRITY_VIOLATION");
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.authorizationApproval.findFirst).toHaveBeenCalledTimes(2);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects an approval timestamp in the future", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.authorizationApproval.findFirst.mockResolvedValue({
      id: "approval-1",
      approverId: "manager-1",
      decision: "APPROVED",
      approvedAt: new Date(Date.now() + 60_000),
    });
    db.$transaction.mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" })).rejects.toThrow("AUTHORIZATION_INTEGRITY_VIOLATION");
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(transaction.purchase.create).not.toHaveBeenCalled();
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects an approval timestamp that predates the authorization request", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.authorizationApproval.findFirst.mockResolvedValue({
      id: "approval-1",
      approverId: "manager-1",
      decision: "APPROVED",
      approvedAt: new Date("2026-09-29T09:59:59.999Z"),
    });
    db.$transaction.mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" })).rejects.toThrow("AUTHORIZATION_INTEGRITY_VIOLATION");
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(transaction.purchase.create).not.toHaveBeenCalled();
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects a retry when approval time moves outside the authorization window", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    transaction.authorizationApproval.findFirst
      .mockResolvedValueOnce({ id: "approval-1", approverId: "manager-1", decision: "APPROVED", approvedAt })
      .mockResolvedValueOnce({ id: "approval-2", approverId: "manager-1", decision: "APPROVED", approvedAt: new Date("2026-09-29T10:06:00.000Z") });
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" })).rejects.toThrow("AUTHORIZATION_INTEGRITY_VIOLATION");
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.authorizationApproval.findFirst).toHaveBeenCalledTimes(2);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects a retry when authorization target data changes", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    const changed = authorization();
    changed.requestedData.items[0].unitCost = 99;
    transaction.authorizationRequest.findUnique
      .mockResolvedValueOnce(authorization())
      .mockResolvedValueOnce(changed);
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" })).rejects.toThrow("AUTHORIZATION_INTEGRITY_VIOLATION");
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects a retry when a purchase product is no longer valid for the branch", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    transaction.product.findMany
      .mockResolvedValueOnce([{ id: "product-1" }])
      .mockResolvedValueOnce([]);
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" })).rejects.toThrow("PURCHASE_PRODUCT_INVALID");
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.product.findMany).toHaveBeenCalledTimes(2);
    for (const call of transaction.product.findMany.mock.calls) {
      expect(call[0]).toEqual(expect.objectContaining({
        where: expect.objectContaining({
          organizationId: "org-1",
          branchProducts: { some: { branchId: "branch-1", isEnabled: true } },
        }),
        select: { id: true },
      }));
    }
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects a retry when the authorization requester changes organization", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    let requesterLookupCount = 0;
    transaction.user.findUnique.mockImplementation(async ({ where }: any) => {
      if (where.id === "requester-1") {
        requesterLookupCount += 1;
        return { organizationId: requesterLookupCount === 1 ? "org-1" : "org-2" };
      }
      return { status: "ACTIVE", organizationId: "org-1", branchAccess: [{ branchId: "branch-1" }], roles: [{ role: { name: "GERENTE" } }] };
    });
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" })).rejects.toThrow("AUTHORIZATION_REFERENCE_INTEGRITY_VIOLATION");
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(requesterLookupCount).toBe(2);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects a retry when the purchase branch changes organization", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    transaction.branch.findUnique
      .mockResolvedValueOnce({ organizationId: "org-1" })
      .mockResolvedValueOnce({ organizationId: "org-2" });
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" })).rejects.toThrow("AUTHORIZATION_REFERENCE_INTEGRITY_VIOLATION");
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.branch.findUnique).toHaveBeenCalledTimes(2);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects a retry when the purchase employee changes organization", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    transaction.employee.findUnique
      .mockResolvedValueOnce({ organizationId: "org-1" })
      .mockResolvedValueOnce({ organizationId: "org-2" });
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" })).rejects.toThrow("AUTHORIZATION_REFERENCE_INTEGRITY_VIOLATION");
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.employee.findUnique).toHaveBeenCalledTimes(2);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects a retry when the authorization supplier changes organization", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    transaction.supplier.findUnique
      .mockResolvedValueOnce({ organizationId: "org-1" })
      .mockResolvedValueOnce({ organizationId: "org-2" });
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" })).rejects.toThrow("AUTHORIZATION_REFERENCE_INTEGRITY_VIOLATION");
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.supplier.findUnique).toHaveBeenCalledTimes(2);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });
});
