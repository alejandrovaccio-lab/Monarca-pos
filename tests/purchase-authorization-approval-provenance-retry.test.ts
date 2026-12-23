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
    user: { findUnique: vi.fn().mockImplementation(async ({ where }: any) =>
      where.id === "requester-1"
        ? { organizationId: "org-1" }
        : { status: "ACTIVE", organizationId: "org-1", branchAccess: [{ branchId: "branch-1" }], roles: [{ role: { name: "GERENTE" } }] }
    ) },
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

const serializationConflict = Object.assign(
  new Error("Transaction failed due to a write conflict or a deadlock. Please retry this transaction"),
  { code: "P2034" },
);

beforeEach(() => vi.clearAllMocks());

describe("purchase authorization approval provenance across serializable retries", () => {
  it("rejects a retry when the approval record is replaced despite matching approver and timestamp", async () => {
    const transaction = tx();
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    transaction.authorizationApproval.findFirst
      .mockResolvedValueOnce({ id: "approval-1", approverId: "manager-1", decision: "APPROVED", approvedAt })
      .mockResolvedValueOnce({ id: "approval-2", approverId: "manager-1", decision: "APPROVED", approvedAt });

    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(
      executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" }),
    ).rejects.toThrow("AUTHORIZATION_INTEGRITY_VIOLATION");

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.authorizationApproval.findFirst).toHaveBeenCalledTimes(2);
    const expectedApprovalLookup = {
      where: { authorizationRequestId: "auth-1" },
      orderBy: [{ approvedAt: "desc" }, { id: "desc" }],
      select: { id: true, approverId: true, decision: true, approvedAt: true },
    };
    expect(transaction.authorizationApproval.findFirst).toHaveBeenNthCalledWith(1, expectedApprovalLookup);
    expect(transaction.authorizationApproval.findFirst).toHaveBeenNthCalledWith(2, expectedApprovalLookup);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });
 
  it("rejects a retry when the approval record disappears after a serialization conflict", async () => {
    const transaction = tx();
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    transaction.authorizationApproval.findFirst
      .mockResolvedValueOnce({ id: "approval-1", approverId: "manager-1", decision: "APPROVED", approvedAt })
      .mockResolvedValueOnce(null);

    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(
      executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" }),
    ).rejects.toThrow("AUTHORIZATION_INTEGRITY_VIOLATION");

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.authorizationApproval.findFirst).toHaveBeenCalledTimes(2);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });


  it("rejects a retry when the same approval record receives a different in-window timestamp", async () => {
    const transaction = tx();
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    transaction.authorizationApproval.findFirst
      .mockResolvedValueOnce({ id: "approval-1", approverId: "manager-1", decision: "APPROVED", approvedAt })
      .mockResolvedValueOnce({
        id: "approval-1",
        approverId: "manager-1",
        decision: "APPROVED",
        approvedAt: new Date(approvedAt.getTime() + 1_000),
      });

    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(
      executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" }),
    ).rejects.toThrow("AUTHORIZATION_INTEGRITY_VIOLATION");

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.authorizationApproval.findFirst).toHaveBeenCalledTimes(2);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });


  it("rejects a retry when a newer approval-history record supersedes the earlier approval with a rejection", async () => {
    const transaction = tx();
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    transaction.authorizationApproval.findFirst
      .mockResolvedValueOnce({
        id: "approval-1",
        approverId: "manager-1",
        decision: "APPROVED",
        approvedAt,
      })
      .mockResolvedValueOnce({
        id: "approval-2",
        approverId: "manager-1",
        decision: "REJECTED",
        approvedAt: new Date(approvedAt.getTime() + 1_000),
      });

    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(
      executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" }),
    ).rejects.toThrow("AUTHORIZATION_INTEGRITY_VIOLATION");

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.authorizationApproval.findFirst).toHaveBeenCalledTimes(2);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });


  it("rejects a retry when a same-timestamp approval-history tie resolves to a newer rejected record", async () => {
    const transaction = tx();
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    transaction.authorizationApproval.findFirst
      .mockResolvedValueOnce({
        id: "approval-1",
        approverId: "manager-1",
        decision: "APPROVED",
        approvedAt,
      })
      .mockResolvedValueOnce({
        id: "approval-2",
        approverId: "manager-1",
        decision: "REJECTED",
        approvedAt,
      });

    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(
      executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" }),
    ).rejects.toThrow("AUTHORIZATION_INTEGRITY_VIOLATION");

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.authorizationApproval.findFirst).toHaveBeenCalledTimes(2);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

});
