import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/core/purchases", () => ({
  executeApprovedPurchaseReceipt: vi.fn(),
  requestPurchaseReceipt: vi.fn(),
}));

vi.mock("../src/core/auth-context", () => ({
  getAuthenticatedContext: vi.fn().mockReturnValue(null),
}));

import { executeApprovedPurchaseReceipt } from "../src/core/purchases";
import { postPurchaseExecution } from "../src/api/purchases";

const executeMock = vi.mocked(executeApprovedPurchaseReceipt);

beforeEach(() => {
  vi.resetAllMocks();
});

describe("purchase execution API error mapping", () => {
  it("returns HTTP 409 when a purchase folio already exists in the branch", async () => {
    executeMock.mockRejectedValueOnce(new Error("PURCHASE_FOLIO_ALREADY_EXISTS"));

    const response = await postPurchaseExecution({ requestId: "auth-1", executorId: "manager-1" });

    expect(response).toEqual({
      status: 409,
      body: { error: "PURCHASE_FOLIO_ALREADY_EXISTS" },
    });
  });

  it("keeps unexpected purchase execution errors as HTTP 500", async () => {
    executeMock.mockRejectedValueOnce(new Error("UNEXPECTED_DATABASE_FAILURE"));

    const response = await postPurchaseExecution({ requestId: "auth-1", executorId: "manager-1" });

    expect(response).toEqual({
      status: 500,
      body: { error: "INTERNAL_SERVER_ERROR" },
    });
  });
});
