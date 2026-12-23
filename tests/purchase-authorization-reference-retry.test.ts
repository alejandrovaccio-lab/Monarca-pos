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
    id: "auth-1",
    organizationId: "org-1",
    branchId: "branch-1",
    requestedById: "requester-1",
    status: "APPROVED",
    type: "OTHER",
    reason: "Resurtido autorizado",
    entityType: "Purchase",
    entityId: "purchase-1",
    beforeData: null,
    requestedAt,
    resolvedAt: new Date("2026-09-29T10:05:00.000Z"),
    integrityHash: "test-integrity-hash",
    requestedData: {
      purchaseId: "purchase-1",
      branchId: "branch-1",
      supplierId: "supplier-1",
      folio: "FAC-523",
      employeeId: "emp-1",
      purchasedAt: requestedAt.toISOString(),
      items: [{ productId: "product-1", quantity: 10, unitCost: 25, taxRate: 16 }],
    },
  };
}

function tx() {
  return {
    $queryRaw: vi.fn().mockResolvedValue([]),
    authorizationRequest: { findUnique: vi.fn().mockResolvedValue(authorization()) },
    user: {
      findUnique: vi.fn().mockResolvedValue({
        status: "ACTIVE",
        organizationId: "org-1",
        branchAccess: [{ branchId: "branch-1" }],
        roles: [{ role: { name: "GERENTE" } }],
      }),
    },
    authorizationApproval: {
      findFirst: vi.fn().mockResolvedValue({
        id: "approval-1",
        approverId: "manager-1",
        decision: "APPROVED",
        approvedAt,
      }),
    },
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

describe("purchase authorization reference integrity across serializable retries", () => {
  it.each([
    ["branch", "branch", "AUTHORIZATION_REFERENCE_INTEGRITY_VIOLATION"],
    ["supplier", "supplier", "AUTHORIZATION_REFERENCE_INTEGRITY_VIOLATION"],
    ["employee", "employee", "AUTHORIZATION_REFERENCE_INTEGRITY_VIOLATION"],
  ])("rejects a retry when the %s organization changes", async (_label, reference) => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);

    const lookup = transaction[reference as "branch" | "supplier" | "employee"].findUnique;
    lookup
      .mockResolvedValueOnce({ organizationId: "org-1" })
      .mockResolvedValueOnce({ organizationId: "org-2" });

    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(
      executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" }),
    ).rejects.toThrow("AUTHORIZATION_REFERENCE_INTEGRITY_VIOLATION");

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it.each([
    ["branch", "branch"],
    ["supplier", "supplier"],
    ["employee", "employee"],
  ])("rejects a retry when the %s reference is deleted", async (_label, reference) => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);

    const lookup = transaction[reference as "branch" | "supplier" | "employee"].findUnique;
    lookup
      .mockResolvedValueOnce({ organizationId: "org-1" })
      .mockResolvedValueOnce(null);

    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(
      executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" }),
    ).rejects.toThrow("AUTHORIZATION_REFERENCE_INTEGRITY_VIOLATION");

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it.each([
    ["changes organization", { organizationId: "org-2" }],
    ["is deleted", null],
  ])("rejects a retry when the requesting user %s", async (_label, retryRequester) => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);

    const executor = {
      status: "ACTIVE",
      organizationId: "org-1",
      branchAccess: [{ branchId: "branch-1" }],
      roles: [{ role: { name: "GERENTE" } }],
    };
    transaction.user.findUnique
      .mockResolvedValueOnce(executor)
      .mockResolvedValueOnce({ organizationId: "org-1" })
      .mockResolvedValueOnce(executor)
      .mockResolvedValueOnce(retryRequester);

    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(
      executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" }),
    ).rejects.toThrow("AUTHORIZATION_REFERENCE_INTEGRITY_VIOLATION");

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.user.findUnique).toHaveBeenCalledTimes(4);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });


  it("rejects a retry when the inventory balance is non-finite", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    transaction.inventoryBalance.findUnique.mockResolvedValue({ quantity: Number.POSITIVE_INFINITY });

    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(
      executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" }),
    ).rejects.toThrow("PURCHASE_INVENTORY_INVALID");

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(2);
    expect(transaction.inventoryBalance.findUnique).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it.each([
    ["NaN", Number.NaN],
    ["above the supported maximum", 100_000_000_000],
  ])("rejects a retry when the inventory balance is %s", async (_label, invalidQuantity) => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    transaction.inventoryBalance.findUnique.mockResolvedValue({ quantity: invalidQuantity });

    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(
      executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" }),
    ).rejects.toThrow("PURCHASE_INVENTORY_INVALID");

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(2);
    expect(transaction.inventoryBalance.findUnique).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects a retry when the resulting inventory balance exceeds the supported maximum", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    transaction.inventoryBalance.findUnique.mockResolvedValue({ quantity: 99_999_999_999.9999 });

    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(
      executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" }),
    ).rejects.toThrow("PURCHASE_INVENTORY_INVALID");

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(2);
    expect(transaction.inventoryBalance.findUnique).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });


  it("rejects a retry when a requested product is no longer enabled for the branch", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    transaction.product.findMany
      .mockResolvedValueOnce([{ id: "product-1" }])
      .mockResolvedValueOnce([]);

    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(
      executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" }),
    ).rejects.toThrow("PURCHASE_PRODUCT_INVALID");

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.product.findMany).toHaveBeenCalledTimes(2);
    for (const call of transaction.product.findMany.mock.calls) {
      expect(call[0]).toEqual(expect.objectContaining({
        where: expect.objectContaining({
          status: "ACTIVE",
          organizationId: "org-1",
          branchProducts: { some: { branchId: "branch-1", isEnabled: true } },
        }),
        select: { id: true },
      }));
    }
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.findUnique).not.toHaveBeenCalled();
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });


  it("does not duplicate a receipt if the purchase already exists on retry", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    transaction.purchase.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "purchase-1" });
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(
      executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" }),
    ).rejects.toThrow("PURCHASE_ALREADY_EXECUTED");

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.purchase.findUnique).toHaveBeenCalledTimes(2);
    expect(transaction.purchase.findUnique).toHaveBeenNthCalledWith(2, { where: { id: "purchase-1" } });
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.branch.findUnique).toHaveBeenCalledTimes(1);
    expect(transaction.product.findMany).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.findUnique).not.toHaveBeenCalled();
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects a retry if the authorization is revoked after a serialization conflict", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    transaction.authorizationRequest.findUnique
      .mockResolvedValueOnce(authorization())
      .mockResolvedValueOnce({ ...authorization(), status: "REJECTED" });
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(
      executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" }),
    ).rejects.toThrow("AUTHORIZATION_NOT_APPROVED");

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.authorizationRequest.findUnique).toHaveBeenCalledTimes(2);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.purchase.findUnique).toHaveBeenCalledTimes(1);
    expect(transaction.product.findMany).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.findUnique).not.toHaveBeenCalled();
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects a retry when the approval record disappears after a serialization conflict", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    transaction.authorizationApproval.findFirst
      .mockResolvedValueOnce({ id: "approval-1", approverId: "manager-1", decision: "APPROVED", approvedAt })
      .mockResolvedValueOnce(null);
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(
      executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" }),
    ).rejects.toThrow("AUTHORIZATION_INTEGRITY_VIOLATION");

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.authorizationApproval.findFirst).toHaveBeenCalledTimes(2);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.purchase.findUnique).toHaveBeenCalledTimes(1);
    expect(transaction.product.findMany).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.findUnique).not.toHaveBeenCalled();
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects a retry when the latest approval decision is no longer approved", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    transaction.authorizationApproval.findFirst
      .mockResolvedValueOnce({ id: "approval-1", approverId: "manager-1", decision: "APPROVED", approvedAt })
      .mockResolvedValueOnce({ id: "approval-1", approverId: "manager-1", decision: "REJECTED", approvedAt });
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(
      executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" }),
    ).rejects.toThrow("AUTHORIZATION_INTEGRITY_VIOLATION");

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.authorizationApproval.findFirst).toHaveBeenCalledTimes(2);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.purchase.findUnique).toHaveBeenCalledTimes(1);
    expect(transaction.product.findMany).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.findUnique).not.toHaveBeenCalled();
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects a retry when the recorded approver changes to another user", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    transaction.authorizationApproval.findFirst
      .mockResolvedValueOnce({ id: "approval-1", approverId: "manager-1", decision: "APPROVED", approvedAt })
      .mockResolvedValueOnce({ id: "approval-1", approverId: "manager-2", decision: "APPROVED", approvedAt });
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(
      executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" }),
    ).rejects.toThrow("AUTHORIZATION_APPROVER_MISMATCH");

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.authorizationApproval.findFirst).toHaveBeenCalledTimes(2);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.purchase.findUnique).toHaveBeenCalledTimes(1);
    expect(transaction.product.findMany).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.findUnique).not.toHaveBeenCalled();
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it.each([
    ["purchase primary key", ["id"], "PURCHASE_ALREADY_EXECUTED"],
    ["branch and folio columns", ["branchId", "folio"], "PURCHASE_FOLIO_ALREADY_EXISTS"],
    ["named branch-folio constraint", "Purchase_branchId_folio_key", "PURCHASE_FOLIO_ALREADY_EXISTS"],
  ])("maps a purchase unique conflict on %s to a stable domain error", async (_label, target, expectedCode) => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    const uniqueConflict = Object.assign(new Error("Unique constraint failed"), {
      code: "P2002",
      meta: { target },
    });
    transaction.purchase.create.mockRejectedValueOnce(uniqueConflict);
    db.$transaction.mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(
      executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" }),
    ).rejects.toThrow(expectedCode as string);

    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.findUnique).not.toHaveBeenCalled();
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it("preserves an unrelated purchase unique conflict instead of misclassifying it", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    const unrelatedConflict = Object.assign(new Error("Unrelated unique constraint"), {
      code: "P2002",
      meta: { target: ["supplierId"] },
    });
    transaction.purchase.create.mockRejectedValueOnce(unrelatedConflict);
    db.$transaction.mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(
      executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" }),
    ).rejects.toBe(unrelatedConflict);

    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

  it("rejects a retry when the approval record is replaced with another id", async () => {
    const transaction = tx();
    db.authorizationRequest.findUnique.mockResolvedValue(authorization());
    transaction.purchase.create.mockRejectedValueOnce(serializationConflict);
    transaction.authorizationApproval.findFirst
      .mockResolvedValueOnce({ id: "approval-1", approverId: "manager-1", decision: "APPROVED", approvedAt })
      .mockResolvedValueOnce({ id: "approval-2", approverId: "manager-1", decision: "APPROVED", approvedAt });
    db.$transaction
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction))
      .mockImplementationOnce(async (callback: (value: any) => unknown) => callback(transaction));

    await expect(
      executeApprovedPurchaseReceipt({ requestId: "auth-1", executorId: "manager-1" }),
    ).rejects.toThrow("AUTHORIZATION_INTEGRITY_VIOLATION");

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.authorizationApproval.findFirst).toHaveBeenCalledTimes(2);
    expect(transaction.purchase.create).toHaveBeenCalledTimes(1);
    expect(transaction.purchase.findUnique).toHaveBeenCalledTimes(1);
    expect(transaction.product.findMany).toHaveBeenCalledTimes(1);
    expect(transaction.inventoryBalance.findUnique).not.toHaveBeenCalled();
    expect(transaction.inventoryBalance.upsert).not.toHaveBeenCalled();
    expect(transaction.inventoryMovement.create).not.toHaveBeenCalled();
    expect(transaction.productCost.create).not.toHaveBeenCalled();
    expect(transaction.auditLog.create).not.toHaveBeenCalled();
  });

});
