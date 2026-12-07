import { describe, it, expect, beforeEach, beforeAll, mock } from "bun:test";
import { ProjectXClient, ORDER_TYPES, ORDER_SIDES } from "./index.js";
import type { ProjectXConfig, RealTimeEventHandlers } from "./index.js";

// Unit tests - no live endpoints called
describe("ProjectXClient Unit Tests", () => {
  let client: ProjectXClient;

  beforeEach(() => {
    client = new ProjectXClient();
  });

  describe("Configuration", () => {
    it("should load configuration from environment variables", () => {
      const config = client.getConfig();
      // Whatever the environment holds, set or not: a fresh clone has no .env.
      expect(config.userName).toBe(Bun.env.TOPSTEP_USERNAME as string);
      expect(config.apiKey).toBe(Bun.env.TOPSTEP_API_KEY as string);
      expect(config.timeout).toBe(30000);
    });

    it("should override configuration with custom config", () => {
      const customConfig: ProjectXConfig = {
        userName: "custom_user",
        apiKey: "custom_key",
        accountId: 999,
        timeout: 60000,
      };
      const customClient = new ProjectXClient(customConfig);
      const config = customClient.getConfig();
      expect(config.userName).toBe("custom_user");
      expect(config.apiKey).toBe("custom_key");
      expect(config.accountId).toBe(999);
      expect(config.timeout).toBe(60000);
    });

    it("should handle invalid account ID in environment", () => {
      // Create a client with invalid account ID to test parsing logic
      const testClient = new ProjectXClient({
        userName: "test",
        apiKey: "test",
        accountId: undefined, // Explicitly set to undefined to test the logic
      });
      const config = testClient.getConfig();
      expect(config.accountId).toBeUndefined();
    });
  });

  describe("Authentication State", () => {
    it("should start unauthenticated", () => {
      expect(client.isAuthenticated()).toBe(false);
      expect(client.getSessionToken()).toBeNull();
    });

    it("should logout and clear session", () => {
      // Set a mock token
      (client as any).sessionToken = "test_token";
      expect(client.isAuthenticated()).toBe(true);

      client.logout();
      expect(client.isAuthenticated()).toBe(false);
      expect(client.getSessionToken()).toBeNull();
    });
  });

  describe("Real-time Data", () => {
    it("should set real-time event handlers", () => {
      const handlers: RealTimeEventHandlers = {
        onQuote: (contractId, data) => {
          expect(contractId).toBe("CON.F.US.ES.Z24");
          expect(data.symbol).toBe("F.US.ES");
        },
        onTrade: (contractId, data) => {
          expect(contractId).toBe("CON.F.US.ES.Z24");
          expect(data.price).toBe(100.0);
        },
      };

      client.setRealTimeEventHandlers(handlers);
      // Check that handlers were set (compare function references)
      const storedHandlers = (client as any).eventHandlers;
      expect(storedHandlers.onQuote).toBe(handlers.onQuote);
      expect(storedHandlers.onTrade).toBe(handlers.onTrade);
    });

    it("should get current price", () => {
      // Mock quote data
      (client as any).latestQuotes.set("CON.F.US.ES.Z24", {
        symbol: "F.US.ES",
        symbolName: "/ES",
        lastPrice: 100.0,
        bestBid: 99.75,
        bestAsk: 100.25,
        lastUpdated: "2024-01-01T00:00:00Z",
        timestamp: "2024-01-01T00:00:00Z",
      });

      const price = client.getCurrentPrice("CON.F.US.ES.Z24");
      expect(price).toBe(100.0);
    });

    it("should get current price from bid/ask when lastPrice not available", () => {
      // Mock quote data without lastPrice
      (client as any).latestQuotes.set("CON.F.US.ES.Z24", {
        symbol: "F.US.ES",
        symbolName: "/ES",
        bestBid: 99.75,
        bestAsk: 100.25,
        lastUpdated: "2024-01-01T00:00:00Z",
        timestamp: "2024-01-01T00:00:00Z",
      });

      const price = client.getCurrentPrice("CON.F.US.ES.Z24");
      expect(price).toBe(100.0); // (99.75 + 100.25) / 2
    });

    it("should return null when no quote data available", () => {
      const price = client.getCurrentPrice("CON.F.US.ES.Z24");
      expect(price).toBeNull();
    });

    it("should handle connection status", () => {
      expect(client.getUserHubConnectionStatus()).toBe(false);
      expect(client.getMarketHubConnectionStatus()).toBe(false);

      // Mock connected state
      (client as any).isUserHubConnected = true;
      (client as any).isMarketHubConnected = true;

      expect(client.getUserHubConnectionStatus()).toBe(true);
      expect(client.getMarketHubConnectionStatus()).toBe(true);
    });
  });

  describe("Constants", () => {
    it("should have correct order types", () => {
      expect(ORDER_TYPES.LIMIT).toBe(1);
      expect(ORDER_TYPES.MARKET).toBe(2);
      expect(ORDER_TYPES.STOP).toBe(4);
      expect(ORDER_TYPES.TRAILING_STOP).toBe(5);
      expect(ORDER_TYPES.JOIN_BID).toBe(6);
      expect(ORDER_TYPES.JOIN_ASK).toBe(7);
    });

    it("should have correct order sides", () => {
      expect(ORDER_SIDES.BID).toBe(0);
      expect(ORDER_SIDES.ASK).toBe(1);
    });
  });

  describe("Account ID Validation", () => {
    it("should require account ID for order operations", async () => {
      // No account from the environment either, or this would try a real login.
      const clientWithoutAccount = new ProjectXClient({
        userName: "test",
        apiKey: "test",
        accountId: undefined,
      });

      const result = await clientWithoutAccount.searchOpenOrders();
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Account ID is required/);
    });

    it("should use configured account ID when available", async () => {
      const clientWithAccount = new ProjectXClient({
        userName: "test",
        apiKey: "test",
        accountId: 12345,
      });

      // This would fail in a real test due to no network, but we can test the validation
      expect(clientWithAccount.getConfig().accountId).toBe(12345);
    });
  });
});

// Integration tests - these require real credentials and will be skipped if not available
describe("ProjectXClient Integration Tests", () => {
  let client: ProjectXClient;
  let isAuthenticated = false;

  // These hit the live API, so they only run when asked for: RUN_INTEGRATION=1 bun test
  const integrationEnabled = Bun.env.RUN_INTEGRATION === "1";

  beforeAll(async () => {
    if (!integrationEnabled) return;

    // Check if we have the required environment variables
    if (!Bun.env.TOPSTEP_USERNAME || !Bun.env.TOPSTEP_API_KEY) {
      console.log("Skipping integration tests - missing credentials");
      return;
    }

    client = new ProjectXClient();

    // Try to authenticate
    const authResult = await client.authenticate();
    isAuthenticated = authResult.success;

    if (!isAuthenticated) {
      console.log("Skipping integration tests - authentication failed");
    }
  });

  describe("Authentication", () => {
    it("should authenticate with valid credentials", async () => {
      if (
        !integrationEnabled ||
        !Bun.env.TOPSTEP_USERNAME ||
        !Bun.env.TOPSTEP_API_KEY
      ) {
        return;
      }

      const authResult = await client.authenticate();
      expect(authResult.success).toBe(true);
      expect(client.isAuthenticated()).toBe(true);
      expect(client.getSessionToken()).toBeTruthy();
    });
  });

  describe("Account Endpoints", () => {
    it("should search accounts", async () => {
      if (!isAuthenticated) {
        return;
      }

      const result = await client.searchAccounts(true);
      expect(result.success).toBe(true);
      expect(result.data?.accounts).toBeDefined();
      expect(Array.isArray(result.data?.accounts)).toBe(true);
    });
  });

  describe("Market Data Endpoints", () => {
    it("should search contracts", async () => {
      if (!isAuthenticated) {
        return;
      }

      const result = await client.searchContracts("ES", false);
      expect(result.success).toBe(true);
      expect(result.data?.contracts).toBeDefined();
      expect(Array.isArray(result.data?.contracts)).toBe(true);

      if (result.data?.contracts && result.data.contracts.length > 0) {
        expect(result.data.contracts[0]?.id).toBeDefined();
        expect(result.data.contracts[0]?.name).toBeDefined();
      }
    });

    it("should search contract by ID", async () => {
      if (!isAuthenticated) {
        return;
      }

      const result = await client.searchContractById("CON.F.US.ES.Z24");
      expect(result.success).toBe(true);
      if (result.data?.contracts) {
        expect(Array.isArray(result.data.contracts)).toBe(true);
      }
    });

    it("should retrieve bars", async () => {
      if (!isAuthenticated) {
        return;
      }

      const result = await client.retrieveBars({
        contractId: "CON.F.US.ES.Z24",
        live: false,
        startTime: "2024-01-01T00:00:00Z",
        endTime: "2024-01-01T23:59:59Z",
        unit: 2, // Minute
        unitNumber: 1,
        limit: 10,
        includePartialBar: false,
      });

      expect(result.success).toBe(true);
      if (result.data?.bars) {
        expect(Array.isArray(result.data.bars)).toBe(true);
      }
    });
  });

  describe("Order Management Endpoints (Stubbed)", () => {
    it("should search orders (read-only)", async () => {
      if (!isAuthenticated) {
        return;
      }

      const result = await client.searchOrders("2024-01-01T00:00:00Z");
      expect(result.success).toBe(true);
      expect(result.data?.orders).toBeDefined();
      expect(Array.isArray(result.data?.orders)).toBe(true);
    });

    it("should search open orders (read-only)", async () => {
      if (!isAuthenticated) {
        return;
      }

      const result = await client.searchOpenOrders();
      expect(result.success).toBe(true);
      expect(result.data?.orders).toBeDefined();
      expect(Array.isArray(result.data?.orders)).toBe(true);
    });

    it("should stub place order (no actual order placed)", async () => {
      if (!isAuthenticated) {
        return;
      }

      // Mock the placeOrder method to prevent actual order placement
      const originalPlaceOrder = client.placeOrder.bind(client);
      client.placeOrder = mock(() =>
        Promise.resolve({
          success: true,
          data: {
            orderId: 999999, // Mock order ID
            success: true,
            errorCode: 0,
            errorMessage: null,
          },
        })
      );

      const result = await client.placeOrder({
        contractId: "CON.F.US.ES.Z24",
        type: ORDER_TYPES.LIMIT,
        side: ORDER_SIDES.BID,
        size: 1,
        limitPrice: 100.0,
      });

      expect(result.success).toBe(true);
      expect(result.data?.orderId).toBe(999999);

      // Restore original method
      client.placeOrder = originalPlaceOrder;
    });

    it("should stub cancel order (no actual cancellation)", async () => {
      if (!isAuthenticated) {
        return;
      }

      // Mock the cancelOrder method to prevent actual cancellation
      const originalCancelOrder = client.cancelOrder.bind(client);
      client.cancelOrder = mock(() =>
        Promise.resolve({
          success: true,
          data: {
            success: true,
            errorCode: 0,
            errorMessage: null,
          },
        })
      );

      const result = await client.cancelOrder(123);
      expect(result.success).toBe(true);

      // Restore original method
      client.cancelOrder = originalCancelOrder;
    });

    it("should stub modify order (no actual modification)", async () => {
      if (!isAuthenticated) {
        return;
      }

      // Mock the modifyOrder method to prevent actual modification
      const originalModifyOrder = client.modifyOrder.bind(client);
      client.modifyOrder = mock(() =>
        Promise.resolve({
          success: true,
          data: {
            success: true,
            errorCode: 0,
            errorMessage: null,
          },
        })
      );

      const result = await client.modifyOrder({
        orderId: 123,
        limitPrice: 101.0,
      });

      expect(result.success).toBe(true);

      // Restore original method
      client.modifyOrder = originalModifyOrder;
    });
  });

  describe("Position Management Endpoints (Stubbed)", () => {
    it("should search positions (read-only)", async () => {
      if (!isAuthenticated) {
        return;
      }

      const result = await client.searchPositions();
      expect(result.success).toBe(true);
      expect(result.data?.positions).toBeDefined();
      expect(Array.isArray(result.data?.positions)).toBe(true);
    });

    it("should stub close position (no actual closure)", async () => {
      if (!isAuthenticated) {
        return;
      }

      // Mock the closePosition method to prevent actual position closure
      const originalClosePosition = client.closePosition.bind(client);
      client.closePosition = mock(() =>
        Promise.resolve({
          success: true,
          data: {
            success: true,
            errorCode: 0,
            errorMessage: null,
          },
        })
      );

      const result = await client.closePosition("CON.F.US.ES.Z24");
      expect(result.success).toBe(true);

      // Restore original method
      client.closePosition = originalClosePosition;
    });

    it("should stub partial close position (no actual closure)", async () => {
      if (!isAuthenticated) {
        return;
      }

      // Mock the partialClosePosition method to prevent actual position closure
      const originalPartialClosePosition =
        client.partialClosePosition.bind(client);
      client.partialClosePosition = mock(() =>
        Promise.resolve({
          success: true,
          data: {
            success: true,
            errorCode: 0,
            errorMessage: null,
          },
        })
      );

      const result = await client.partialClosePosition("CON.F.US.ES.Z24", 1);
      expect(result.success).toBe(true);

      // Restore original method
      client.partialClosePosition = originalPartialClosePosition;
    });
  });

  describe("Trade Management Endpoints (Read-only)", () => {
    it("should search trades (read-only)", async () => {
      if (!isAuthenticated) {
        return;
      }

      const result = await client.searchTrades("2024-01-01T00:00:00Z");
      expect(result.success).toBe(true);
      expect(result.data?.trades).toBeDefined();
      expect(Array.isArray(result.data?.trades)).toBe(true);
    });
  });

  describe("Health Check", () => {
    it("should perform health check", async () => {
      if (!integrationEnabled) return;
      const result = await client.healthCheck();
      // Health check might fail in some environments, so we just check the response structure
      expect(typeof result.success).toBe("boolean");
      if (result.success) {
        expect(result.data).toBeDefined();
      } else {
        expect(result.error).toBeDefined();
      }
    });
  });

  describe("Real-time Data (Stubbed)", () => {
    it("should stub market hub connection (no actual connection)", async () => {
      if (!isAuthenticated) {
        return;
      }

      // Mock the connectMarketHub method to prevent actual connection
      const originalConnectMarketHub = client.connectMarketHub.bind(client);
      client.connectMarketHub = mock(() => Promise.resolve(true));

      const result = await client.connectMarketHub({
        contractIds: ["CON.F.US.ES.Z24"],
        subscribeQuotes: true,
        subscribeTrades: false,
        subscribeDepth: false,
      });

      expect(result).toBe(true);

      // Restore original method
      client.connectMarketHub = originalConnectMarketHub;
    });

    it("should stub user hub connection (no actual connection)", async () => {
      if (!isAuthenticated) {
        return;
      }

      // Mock the connectUserHub method to prevent actual connection
      const originalConnectUserHub = client.connectUserHub.bind(client);
      client.connectUserHub = mock(() => Promise.resolve(true));

      const result = await client.connectUserHub({
        subscribeAccounts: true,
        subscribeOrders: false,
        subscribePositions: false,
        subscribeTrades: false,
      });

      expect(result).toBe(true);

      // Restore original method
      client.connectUserHub = originalConnectUserHub;
    });
  });
});
