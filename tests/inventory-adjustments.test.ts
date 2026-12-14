import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/prisma", () => ({
  prisma: {
    user: { findUnique: vi.fn() },
    branch: { findUnique: vi.fn() },
    product: { findUnique: vi.fn() },
    branchProduct: { findUnique: vi.fn() },
    employee: { findUnique: vi.fn() },
    inventoryBalance: { findUnique: vi.fn(), upsert: vi.fn() },
    inventoryMovement: { create: vi.fn(), findFirst: vi.fn() },
    authorizationRequest: { findUnique: vi.fn(), create: vi.fn() },
    authorizationApproval: { findFirst: vi.fn() },
    auditLog: { create: vi.fn() },
    $transaction: vi.fn(),
  },
}));

import { prisma } from "../src/lib/prisma";
import {
  authorizationIntegrityHash,
} from "../src/core/authorization";
import {
  executeApprovedInventoryAdjustment,
  requestInventoryAdjustment,
} from "../src/core/inventory-adjustments";

const db = prisma as any;

beforeEach(() => {
  vi.clearAllMocks();
  db.user.findUnique.mockImplementation(({ where }: any) => {
    if (where?.id === "cashier-1") {
      return Promise.resolve({
        id: "cashier-1",
        organizationId: "org-1",
        status: "ACTIVE",
        branchAccess: [{ branchId: "branch-1" }],
      });
    }
    return Promise.resolve(null);
  });
});

describe("inventory adjustment authorization", () => {
  it("creates a pending request for a positive entry", async () => {
    db.branch.findUnique.mockResolvedValue({ organizationId: "org-1" });
    db.product.findUnique.mockResolvedValue({ organizationId: "org-1" });
    db.branchProduct.findUnique.mockResolvedValue({ isEnabled: true, product: { organizationId: "org-1" } });
    db.employee.findUnique.mockResolvedValue({ organizationId: "org-1" });
    db.inventoryBalance.findUnique.mockResolvedValue({ quantity: 10 });
    db.authorizationRequest.create.mockResolvedValue({ id: "request-1", status: "PENDING" });

    const result = await requestInventoryAdjustment({
      branchId: "branch-1",
      productId: "product-1",
      requestedById: "cashier-1",
      employeeId: "employee-1",
      type: "ENTRY",
      quantity: 5,
      reason: "Recepción omitida en sistema",
      unitCost: 20,
    });

    expect(result).toEqual({ id: "request-1", status: "PENDING" });
    expect(db.branchProduct.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { branchId_productId: { branchId: "branch-1", productId: "product-1" } },
    }));
    expect(db.authorizationRequest.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        type: "INVENTORY_ADJUSTMENT",
        beforeData: expect.objectContaining({ quantity: 10 }),
        requestedData: expect.objectContaining({ delta: 5, resultingQuantity: 15, employeeId: "employee-1" }),
      }),
    }));
  });

  it("rejects an adjustment for a product not assigned to the branch", async () => {
    db.branch.findUnique.mockResolvedValue({ organizationId: "org-1" });
    db.product.findUnique.mockResolvedValue({ organizationId: "org-1" });
    db.branchProduct.findUnique.mockResolvedValue(null);
    db.employee.findUnique.mockResolvedValue({ organizationId: "org-1" });
    db.inventoryBalance.findUnique.mockResolvedValue({ quantity: 10 });

    await expect(requestInventoryAdjustment({
      branchId: "branch-1",
      productId: "product-1",
      requestedById: "cashier-1",
      employeeId: "employee-1",
      type: "ENTRY",
      quantity: 5,
      reason: "Producto fuera de catálogo de sucursal",
    })).rejects.toThrow("BRANCH_PRODUCT_SCOPE_FORBIDDEN");

    expect(db.authorizationRequest.create).not.toHaveBeenCalled();
  });

  it("rejects an adjustment for a disabled branch product", async () => {
    db.branch.findUnique.mockResolvedValue({ organizationId: "org-1" });
    db.product.findUnique.mockResolvedValue({ organizationId: "org-1" });
    db.branchProduct.findUnique.mockResolvedValue({ isEnabled: false, product: { organizationId: "org-1" } });
    db.employee.findUnique.mockResolvedValue({ organizationId: "org-1" });
    db.inventoryBalance.findUnique.mockResolvedValue({ quantity: 10 });

    await expect(requestInventoryAdjustment({
      branchId: "branch-1",
      productId: "product-1",
      requestedById: "cashier-1",
      employeeId: "employee-1",
      type: "ENTRY",
      quantity: 5,
      reason: "Producto deshabilitado",
    })).rejects.toThrow("BRANCH_PRODUCT_SCOPE_FORBIDDEN");

    expect(db.authorizationRequest.create).not.toHaveBeenCalled();
  });

  it("rejects an adjustment whose branch product points to another organization", async () => {
    db.branch.findUnique.mockResolvedValue({ organizationId: "org-1" });
    db.product.findUnique.mockResolvedValue({ organizationId: "org-1" });
    db.branchProduct.findUnique.mockResolvedValue({ isEnabled: true, product: { organizationId: "org-2" } });
    db.employee.findUnique.mockResolvedValue({ organizationId: "org-1" });
    db.inventoryBalance.findUnique.mockResolvedValue({ quantity: 10 });

    await expect(requestInventoryAdjustment({
      branchId: "branch-1",
      productId: "product-1",
      requestedById: "cashier-1",
      employeeId: "employee-1",
      type: "ENTRY",
      quantity: 5,
      reason: "Asignación inconsistente",
    })).rejects.toThrow("BRANCH_PRODUCT_SCOPE_FORBIDDEN");

    expect(db.authorizationRequest.create).not.toHaveBeenCalled();
  });

  it("rejects an adjustment that would make inventory negative", async () => {
    db.branch.findUnique.mockResolvedValue({ organizationId: "org-1" });
    db.product.findUnique.mockResolvedValue({ organizationId: "org-1" });
    db.branchProduct.findUnique.mockResolvedValue({ isEnabled: true, product: { organizationId: "org-1" } });
    db.employee.findUnique.mockResolvedValue({ organizationId: "org-1" });
    db.inventoryBalance.findUnique.mockResolvedValue({ quantity: 2 });

    await expect(requestInventoryAdjustment({
      branchId: "branch-1",
      productId: "product-1",
      requestedById: "cashier-1",
      employeeId: "employee-1",
      type: "WASTE",
      quantity: 3,
      reason: "Merma",
    })).rejects.toThrow("INVENTORY_NEGATIVE_NOT_ALLOWED");
  });

  function approvedRequest() {
    return {
      id: "request-1",
      organizationId: "org-1",
      branchId: "branch-1",
      status: "APPROVED",
      entityType: "InventoryBalance",
      entityId: "product-1",
      reason: "Conteo físico",
      requestedData: {
        branchId: "branch-1",
        productId: "product-1",
        employeeId: "employee-1",
        adjustmentType: "COUNT_CORRECTION",
        quantity: 2,
        delta: -2,
        resultingQuantity: 8,
        unitCost: 15,
      },
    };
  }

  function configureExecutionMocks(existingMovement: unknown = null) {
    const currentAuthorization = approvedRequest();
    const currentAuthorizationFindUnique = vi.fn().mockResolvedValue(currentAuthorization);
    const authorizationApprovalFindFirst = vi.fn().mockResolvedValue({
      id: "approval-1",
      approverId: "manager-1",
      decision: "APPROVED",
      approvedAt: new Date("2026-09-15T18:00:00.000Z"),
    });

    db.user.findUnique.mockImplementation(({ where }: any) => {
      if (where?.id === "manager-1") {
        return Promise.resolve({
          id: "manager-1",
          organizationId: "org-1",
          status: "ACTIVE",
          roles: [{ role: { name: "GERENTE" } }],
          branchAccess: [{ branchId: "branch-1" }],
        });
      }
      return Promise.resolve(null);
    });
    db.authorizationRequest.findUnique.mockResolvedValue(approvedRequest());
    db.authorizationApproval.findFirst.mockImplementation(authorizationApprovalFindFirst);
    const employeeFindUnique = vi.fn().mockResolvedValue({ organizationId: "org-1" });
    const balanceFindUnique = vi.fn().mockResolvedValue({ quantity: 10 });
    const upsert = vi.fn().mockResolvedValue({});
    const movement = vi.fn().mockResolvedValue({ id: "movement-1" });
    const findFirst = vi.fn().mockResolvedValue(existingMovement);
    const audit = vi.fn().mockResolvedValue({});
    const branchProductFindUnique = vi.fn().mockResolvedValue({ isEnabled: true, product: { organizationId: "org-1" } });
    const executorFindUnique = vi.fn().mockResolvedValue({
      id: "manager-1",
      organizationId: "org-1",
      status: "ACTIVE",
      branchAccess: [{ branchId: "branch-1" }],
    });
    db.branchProduct.findUnique.mockImplementation(branchProductFindUnique);
    const queryRaw = vi.fn().mockResolvedValue([]);
    db.$transaction.mockImplementation(async (callback: any) => callback({
      $queryRaw: queryRaw,
      user: { findUnique: executorFindUnique },
      authorizationRequest: { findUnique: currentAuthorizationFindUnique },
      authorizationApproval: { findFirst: authorizationApprovalFindFirst },
      branchProduct: { findUnique: branchProductFindUnique },
      employee: { findUnique: employeeFindUnique },
      inventoryBalance: { findUnique: balanceFindUnique, upsert },
      inventoryMovement: { findFirst, create: movement },
      auditLog: { create: audit },
    }));
    return {
      upsert,
      movement,
      findFirst,
      audit,
      balanceFindUnique,
      currentAuthorizationFindUnique,
      executorFindUnique,
      authorizationApprovalFindFirst,
      branchProductFindUnique,
      queryRaw,
    };
  }

  it("executes an approved count correction and writes movement and audit", async () => {
    const { upsert, movement, audit, branchProductFindUnique, queryRaw, balanceFindUnique } = configureExecutionMocks();

    const result = await executeApprovedInventoryAdjustment({ requestId: "request-1", executorId: "manager-1" });

    expect(result).toMatchObject({ previousQuantity: 10, newQuantity: 8, delta: -2, adjustmentType: "COUNT_CORRECTION" });
    expect(branchProductFindUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { branchId_productId: { branchId: "branch-1", productId: "product-1" } },
    }));
    expect(queryRaw).toHaveBeenCalledTimes(2);
    expect(queryRaw.mock.invocationCallOrder[1]).toBeLessThan(balanceFindUnique.mock.invocationCallOrder[0]);
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ quantity: 8 }),
      update: { quantity: 8 },
    }));
    expect(movement).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ type: "ADJUSTMENT", quantity: -2, employeeId: "employee-1", referenceId: "request-1" }),
    }));
    expect(audit).toHaveBeenCalledOnce();
  });

  it("rejects execution when the branch product assignment is missing", async () => {
    const { upsert, movement, audit, branchProductFindUnique } = configureExecutionMocks();
    branchProductFindUnique.mockResolvedValue(null);

    await expect(executeApprovedInventoryAdjustment({ requestId: "request-1", executorId: "manager-1" }))
      .rejects.toThrow("BRANCH_PRODUCT_SCOPE_FORBIDDEN");

    expect(branchProductFindUnique).toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
    expect(movement).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("rejects execution when the branch product is disabled", async () => {
    const { upsert, movement, audit, branchProductFindUnique } = configureExecutionMocks();
    branchProductFindUnique.mockResolvedValue({ isEnabled: false, product: { organizationId: "org-1" } });

    await expect(executeApprovedInventoryAdjustment({ requestId: "request-1", executorId: "manager-1" }))
      .rejects.toThrow("BRANCH_PRODUCT_SCOPE_FORBIDDEN");

    expect(upsert).not.toHaveBeenCalled();
    expect(movement).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("rejects execution when the branch product belongs to another organization", async () => {
    const { upsert, movement, audit, branchProductFindUnique } = configureExecutionMocks();
    branchProductFindUnique.mockResolvedValue({ isEnabled: true, product: { organizationId: "org-2" } });

    await expect(executeApprovedInventoryAdjustment({ requestId: "request-1", executorId: "manager-1" }))
      .rejects.toThrow("BRANCH_PRODUCT_SCOPE_FORBIDDEN");

    expect(upsert).not.toHaveBeenCalled();
    expect(movement).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("rejects a pending authorization before changing inventory", async () => {
    configureExecutionMocks();
    db.authorizationRequest.findUnique.mockResolvedValue({ ...approvedRequest(), status: "PENDING" });

    await expect(executeApprovedInventoryAdjustment({ requestId: "request-1", executorId: "manager-1" }))
      .rejects.toThrow("AUTHORIZATION_NOT_APPROVED");
  });

  it("rejects execution when the approver has no access to the authorization branch", async () => {
    configureExecutionMocks();
    db.user.findUnique.mockImplementation(({ where }: any) => {
      if (where?.id === "manager-1") {
        return Promise.resolve({
          id: "manager-1",
          organizationId: "org-1",
          status: "ACTIVE",
          roles: [{ role: { name: "GERENTE" } }],
          branchAccess: [],
        });
      }
      return Promise.resolve(null);
    });

    await expect(executeApprovedInventoryAdjustment({ requestId: "request-1", executorId: "manager-1" }))
      .rejects.toThrow("AUTHORIZATION_SCOPE_FORBIDDEN");
  });

  it("rejects a second execution of the same authorization", async () => {
    const { upsert, movement, audit, findFirst } = configureExecutionMocks({ id: "movement-1" });

    await expect(executeApprovedInventoryAdjustment({ requestId: "request-1", executorId: "manager-1" }))
      .rejects.toThrow("AUTHORIZATION_ALREADY_EXECUTED");

    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { referenceType: "MANUAL_COUNT_CORRECTION", referenceId: "request-1" },
    }));
    expect(upsert).not.toHaveBeenCalled();
    expect(movement).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("requires an approver to execute the approved request", async () => {
    db.user.findUnique.mockResolvedValue({
      id: "cashier-1",
      organizationId: "org-1",
      status: "ACTIVE",
      roles: [{ role: { name: "CAJERO" } }],
      branchAccess: [{ branchId: "branch-1" }],
    });
    await expect(executeApprovedInventoryAdjustment({ requestId: "request-1", executorId: "cashier-1" }))
      .rejects.toThrow("AUTHORIZATION_APPROVER_REQUIRED");
    expect(db.authorizationRequest.findUnique).not.toHaveBeenCalled();
  });

  it("propagates movement creation failure so the transaction can roll back", async () => {
    const { upsert, movement, audit } = configureExecutionMocks();
    movement.mockRejectedValue(new Error("MOVEMENT_CREATE_FAILED"));

    await expect(executeApprovedInventoryAdjustment({ requestId: "request-1", executorId: "manager-1" }))
      .rejects.toThrow("MOVEMENT_CREATE_FAILED");

    expect(upsert).toHaveBeenCalledOnce();
    expect(movement).toHaveBeenCalledOnce();
    expect(audit).not.toHaveBeenCalled();
  });

  it("propagates audit creation failure so the transaction can roll back", async () => {
    const { upsert, movement, audit } = configureExecutionMocks();
    audit.mockRejectedValue(new Error("AUDIT_CREATE_FAILED"));

    await expect(executeApprovedInventoryAdjustment({ requestId: "request-1", executorId: "manager-1" }))
      .rejects.toThrow("AUDIT_CREATE_FAILED");

    expect(upsert).toHaveBeenCalledOnce();
    expect(movement).toHaveBeenCalledOnce();
    expect(audit).toHaveBeenCalledOnce();
  });

  it("does not execute when inventory changed since authorization", async () => {
    const { upsert, movement, audit, balanceFindUnique } = configureExecutionMocks();
    balanceFindUnique.mockResolvedValue({ quantity: 11 });

    await expect(executeApprovedInventoryAdjustment({ requestId: "request-1", executorId: "manager-1" }))
      .rejects.toThrow("INVENTORY_CHANGED_SINCE_REQUEST");

    expect(upsert).not.toHaveBeenCalled();
    expect(movement).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("revalidates authorization status inside the execution transaction", async () => {
    const { upsert, movement, audit, currentAuthorizationFindUnique } = configureExecutionMocks();
    currentAuthorizationFindUnique.mockResolvedValue({ ...approvedRequest(), status: "REJECTED" });

    await expect(executeApprovedInventoryAdjustment({ requestId: "request-1", executorId: "manager-1" }))
      .rejects.toThrow("AUTHORIZATION_NOT_APPROVED");

    expect(upsert).not.toHaveBeenCalled();
    expect(movement).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("rejects a changed authorization payload at the transaction boundary", async () => {
    const { upsert, movement, audit, currentAuthorizationFindUnique } = configureExecutionMocks();
    currentAuthorizationFindUnique.mockResolvedValue({
      ...approvedRequest(),
      requestedData: { ...approvedRequest().requestedData, quantity: 99 },
    });

    await expect(executeApprovedInventoryAdjustment({ requestId: "request-1", executorId: "manager-1" }))
      .rejects.toThrow("AUTHORIZATION_TARGET_INVALID");

    expect(upsert).not.toHaveBeenCalled();
    expect(movement).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("rejects an authorization payload with an extra operation field", async () => {
    const { upsert, movement, audit, currentAuthorizationFindUnique } = configureExecutionMocks();
    currentAuthorizationFindUnique.mockResolvedValue({
      ...approvedRequest(),
      requestedData: { ...approvedRequest().requestedData, targetProductId: "product-2" },
    });

    await expect(executeApprovedInventoryAdjustment({ requestId: "request-1", executorId: "manager-1" }))
      .rejects.toThrow("AUTHORIZATION_TARGET_INVALID");

    expect(upsert).not.toHaveBeenCalled();
    expect(movement).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("rejects an authorization payload with an invalid adjustment type", async () => {
    const { upsert, movement, audit, currentAuthorizationFindUnique } = configureExecutionMocks();
    currentAuthorizationFindUnique.mockResolvedValue({
      ...approvedRequest(),
      requestedData: { ...approvedRequest().requestedData, adjustmentType: "PRICE_CHANGE" },
    });

    await expect(executeApprovedInventoryAdjustment({ requestId: "request-1", executorId: "manager-1" }))
      .rejects.toThrow("AUTHORIZATION_TARGET_INVALID");

    expect(upsert).not.toHaveBeenCalled();
    expect(movement).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("rejects a tampered stored authorization integrity hash", async () => {
    const { upsert, movement, audit, currentAuthorizationFindUnique } = configureExecutionMocks();
    const request = approvedRequest();
    currentAuthorizationFindUnique.mockResolvedValue({
      ...request,
      integrityHash: "0000000000000000000000000000000000000000000000000000000000000000",
    });

    await expect(executeApprovedInventoryAdjustment({ requestId: "request-1", executorId: "manager-1" }))
      .rejects.toThrow("AUTHORIZATION_INTEGRITY_VIOLATION");

    expect(upsert).not.toHaveBeenCalled();
    expect(movement).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("rejects an integrity hash that does not match the changed authorization payload", async () => {
    const { upsert, movement, audit, currentAuthorizationFindUnique } = configureExecutionMocks();
    const request = approvedRequest();
    const originalHash = authorizationIntegrityHash({
      type: "INVENTORY_ADJUSTMENT",
      organizationId: request.organizationId,
      branchId: request.branchId,
      requestedById: "cashier-1",
      entityType: request.entityType,
      entityId: request.entityId,
      reason: request.reason,
      requestedData: request.requestedData,
    });
    currentAuthorizationFindUnique.mockResolvedValue({
      ...request,
      requestedData: { ...request.requestedData, quantity: 99 },
      integrityHash: originalHash,
    });

    await expect(executeApprovedInventoryAdjustment({ requestId: "request-1", executorId: "manager-1" }))
      .rejects.toThrow("AUTHORIZATION_INTEGRITY_VIOLATION");

    expect(upsert).not.toHaveBeenCalled();
    expect(movement).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("revalidates executor status and branch access inside the execution transaction", async () => {
    const { upsert, movement, audit, executorFindUnique } = configureExecutionMocks();
    executorFindUnique.mockResolvedValue({
      id: "manager-1",
      organizationId: "org-1",
      status: "INACTIVE",
      branchAccess: [],
    });

    await expect(executeApprovedInventoryAdjustment({ requestId: "request-1", executorId: "manager-1" }))
      .rejects.toThrow("AUTHORIZATION_SCOPE_FORBIDDEN");

    expect(upsert).not.toHaveBeenCalled();
    expect(movement).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });
});