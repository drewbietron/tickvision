/**
 * ProjectX API Client Usage Example
 *
 * This example demonstrates how to use the ProjectX API client
 * to authenticate and interact with the ProjectX Gateway API.
 */

import {
  ProjectXClient,
  ORDER_TYPES,
  ORDER_SIDES,
} from "../clients/projectx/index.js";
import type {
  ProjectXConfig,
  RetrieveBarsRequest,
  PlaceOrderRequest,
  ModifyOrderRequest,
} from "../clients/projectx/index.js";

async function main() {
  // Create a new ProjectX client instance with configured accountId
  const client = new ProjectXClient({
    userName: "your_username_here",
    apiKey: "your_api_key_here",
    accountId: 536, // Hard-coded account ID for convenience
  });

  try {
    console.log("🔐 Authenticating with ProjectX API...");

    // Authenticate with the API
    const authResult = await client.authenticate();

    if (authResult.success) {
      console.log("✅ Authentication successful!");
      console.log("Session token:", client.getSessionToken());

      // Check if client is authenticated
      console.log("Is authenticated:", client.isAuthenticated());

      // Example: Search for accounts
      console.log("📊 Searching for active accounts...");
      const accountsResult = await client.searchAccounts(true);

      if (accountsResult.success) {
        console.log("✅ Found accounts:", accountsResult.data?.accounts);
      } else {
        console.log("❌ Account search failed:", accountsResult.error);
      }

      // Example: Retrieve historical bars
      console.log("📈 Retrieving historical bars...");
      const barsRequest: RetrieveBarsRequest = {
        contractId: "CON.F.US.RTY.Z24",
        live: false,
        startTime: "2024-12-01T00:00:00Z",
        endTime: "2024-12-31T21:00:00Z",
        unit: 3, // Hour
        unitNumber: 1,
        limit: 7,
        includePartialBar: false,
      };

      const barsResult = await client.retrieveBars(barsRequest);

      if (barsResult.success) {
        console.log(
          "✅ Retrieved bars:",
          barsResult.data?.bars?.length,
          "bars"
        );
        if (barsResult.data?.bars && barsResult.data.bars.length > 0) {
          console.log("First bar:", barsResult.data.bars[0]);
        }
      } else {
        console.log("❌ Bars retrieval failed:", barsResult.error);
      }

      // Example: Search for contracts
      console.log("🔍 Searching for contracts...");
      const contractsResult = await client.searchContracts("NQ", false);

      if (contractsResult.success) {
        console.log(
          "✅ Found contracts:",
          contractsResult.data?.contracts?.length,
          "contracts"
        );
        if (
          contractsResult.data?.contracts &&
          contractsResult.data.contracts.length > 0
        ) {
          console.log("First contract:", contractsResult.data.contracts[0]);
        }
      } else {
        console.log("❌ Contract search failed:", contractsResult.error);
      }

      // Example: Search for contract by ID
      console.log("🔍 Searching for contract by ID...");
      const contractByIdResult = await client.searchContractById(
        "CON.F.US.ENQ.H25"
      );

      if (contractByIdResult.success) {
        console.log(
          "✅ Found contract by ID:",
          contractByIdResult.data?.contracts
        );
      } else {
        console.log(
          "❌ Contract by ID search failed:",
          contractByIdResult.error
        );
      }

      // Example: Search for orders (using configured accountId)
      console.log("📋 Searching for orders...");
      const ordersResult = await client.searchOrders(
        "2024-12-30T16:48:16.003Z", // startTimestamp
        "2025-12-30T16:48:16.003Z" // endTimestamp
        // accountId is optional - uses configured accountId (536)
      );

      if (ordersResult.success) {
        console.log(
          "✅ Found orders:",
          ordersResult.data?.orders?.length,
          "orders"
        );
        if (ordersResult.data?.orders && ordersResult.data.orders.length > 0) {
          console.log("First order:", ordersResult.data.orders[0]);
        }
      } else {
        console.log("❌ Order search failed:", ordersResult.error);
      }

      // Example: Search for open orders (using configured accountId)
      console.log("📋 Searching for open orders...");
      const openOrdersResult = await client.searchOpenOrders();
      // No accountId needed - uses configured accountId (536)

      if (openOrdersResult.success) {
        console.log(
          "✅ Found open orders:",
          openOrdersResult.data?.orders?.length,
          "orders"
        );
        if (
          openOrdersResult.data?.orders &&
          openOrdersResult.data.orders.length > 0
        ) {
          console.log("First open order:", openOrdersResult.data.orders[0]);
        }
      } else {
        console.log("❌ Open orders search failed:", openOrdersResult.error);
      }

      // Example: Place a market order (using configured accountId)
      console.log("📝 Placing a market order...");
      const placeOrderRequest = {
        contractId: "CON.F.US.DA6.M25",
        type: ORDER_TYPES.MARKET,
        side: ORDER_SIDES.ASK, // Sell
        size: 1,
        limitPrice: null,
        stopPrice: null,
        trailPrice: null,
        customTag: "example-order",
        linkedOrderId: null,
        // accountId is optional - uses configured accountId (536)
      };

      const placeOrderResult = await client.placeOrder(placeOrderRequest);

      if (placeOrderResult.success) {
        console.log(
          "✅ Order placed successfully! Order ID:",
          placeOrderResult.data?.orderId
        );

        // Example: Modify the order (using configured accountId)
        console.log("✏️ Modifying order...");
        const modifyOrderRequest = {
          orderId: placeOrderResult.data!.orderId,
          size: 2, // Increase size
          limitPrice: 1604.0, // Add limit price
          stopPrice: null,
          trailPrice: null,
          // accountId is optional - uses configured accountId (536)
        };

        const modifyOrderResult = await client.modifyOrder(modifyOrderRequest);

        if (modifyOrderResult.success) {
          console.log("✅ Order modified successfully!");

          // Example: Cancel the order (using configured accountId)
          console.log("❌ Cancelling order...");
          const cancelOrderResult = await client.cancelOrder(
            placeOrderResult.data!.orderId
          );
          // No accountId needed - uses configured accountId (536)

          if (cancelOrderResult.success) {
            console.log("✅ Order cancelled successfully!");
          } else {
            console.log(
              "❌ Order cancellation failed:",
              cancelOrderResult.error
            );
          }
        } else {
          console.log("❌ Order modification failed:", modifyOrderResult.error);
        }
      } else {
        console.log("❌ Order placement failed:", placeOrderResult.error);
      }

      // Example: Search for open positions (using configured accountId)
      console.log("📊 Searching for open positions...");
      const positionsResult = await client.searchPositions();
      // No accountId needed - uses configured accountId (536)

      if (positionsResult.success) {
        console.log(
          "✅ Found positions:",
          positionsResult.data?.positions?.length,
          "positions"
        );
        if (
          positionsResult.data?.positions &&
          positionsResult.data.positions.length > 0
        ) {
          const position = positionsResult.data.positions[0];
          if (position) {
            console.log("First position:", position);

            // Example: Partially close a position (using configured accountId)
            console.log("🔓 Partially closing position...");
            const partialCloseResult = await client.partialClosePosition(
              position.contractId,
              1 // Close 1 contract
              // accountId is optional - uses configured accountId (536)
            );

            if (partialCloseResult.success) {
              console.log("✅ Position partially closed successfully!");

              // Example: Close the remaining position completely (using configured accountId)
              console.log("🔒 Closing remaining position...");
              const closeResult = await client.closePosition(
                position.contractId
              );
              // No accountId needed - uses configured accountId (536)

              if (closeResult.success) {
                console.log("✅ Position closed completely!");
              } else {
                console.log("❌ Position close failed:", closeResult.error);
              }
            } else {
              console.log("❌ Partial close failed:", partialCloseResult.error);
            }
          }
        }
      } else {
        console.log("❌ Position search failed:", positionsResult.error);
      }

      // Example: Search for trades (using configured accountId)
      console.log("📈 Searching for trades...");
      const tradesResult = await client.searchTrades(
        "2025-01-20T15:47:39.882Z", // startTimestamp
        "2025-01-30T15:47:39.882Z" // endTimestamp
        // accountId is optional - uses configured accountId (536)
      );

      if (tradesResult.success) {
        console.log(
          "✅ Found trades:",
          tradesResult.data?.trades?.length,
          "trades"
        );
        if (tradesResult.data?.trades && tradesResult.data.trades.length > 0) {
          console.log("First trade:", tradesResult.data.trades[0]);

          // Calculate total P&L
          const totalPnL = tradesResult.data.trades
            .filter((trade) => trade.profitAndLoss !== null)
            .reduce((sum, trade) => sum + trade.profitAndLoss!, 0);
          console.log("💰 Total P&L:", totalPnL);

          // Calculate total fees
          const totalFees = tradesResult.data.trades.reduce(
            (sum, trade) => sum + trade.fees,
            0
          );
          console.log("💸 Total fees:", totalFees);
        }
      } else {
        console.log("❌ Trade search failed:", tradesResult.error);
      }

      // Example: Make a generic authenticated request
      console.log("🏥 Checking API health...");
      const healthResult = await client.authenticatedRequest("/health");

      if (healthResult.success) {
        console.log("✅ API health check successful:", healthResult.data);
      } else {
        console.log("❌ API health check failed:", healthResult.error);
      }
    } else {
      console.log("❌ Authentication failed:", authResult.error);
      if (authResult.errorCode) {
        console.log("Error code:", authResult.errorCode);
      }
    }
  } catch (error) {
    console.error("💥 Unexpected error:", error);
  } finally {
    // Clean up by logging out
    client.logout();
    console.log("👋 Logged out from ProjectX API");
  }
}

// Example of using custom configuration
async function exampleWithCustomConfig() {
  const config: ProjectXConfig = {
    userName: "your_username_here",
    apiKey: "your_api_key_here",
    accountId: 536, // Hard-coded account ID for convenience
    timeout: 30000, // 30 seconds
  };

  const client = new ProjectXClient(config);

  // Use the ensureAuthenticated method for automatic authentication
  const isAuthenticated = await client.ensureAuthenticated();

  if (isAuthenticated) {
    console.log("✅ Client is authenticated and ready to use");

    // Search for all accounts (including inactive)
    const allAccountsResult = await client.searchAccounts(false);
    if (allAccountsResult.success) {
      console.log("All accounts:", allAccountsResult.data?.accounts);
    }

    // Retrieve 1-minute bars for the last hour
    const minuteBarsRequest: RetrieveBarsRequest = {
      contractId: "CON.F.US.ES.Z24",
      live: false,
      startTime: new Date(Date.now() - 60 * 60 * 1000).toISOString(), // 1 hour ago
      endTime: new Date().toISOString(),
      unit: 2, // Minute
      unitNumber: 1,
      limit: 60,
      includePartialBar: true,
    };

    const minuteBarsResult = await client.retrieveBars(minuteBarsRequest);
    if (minuteBarsResult.success) {
      console.log("Minute bars:", minuteBarsResult.data?.bars);
    }

    // Search for ES contracts
    const esContractsResult = await client.searchContracts("ES", false);
    if (esContractsResult.success) {
      console.log("ES contracts:", esContractsResult.data?.contracts);
    }

    // Search for specific contract by ID
    const specificContractResult = await client.searchContractById(
      "CON.F.US.ES.Z24"
    );
    if (specificContractResult.success) {
      console.log("Specific contract:", specificContractResult.data?.contracts);
    }

    // Search for orders in the last 30 days (using configured accountId)
    const thirtyDaysAgo = new Date(
      Date.now() - 30 * 24 * 60 * 60 * 1000
    ).toISOString();
    const ordersResult = await client.searchOrders(thirtyDaysAgo);
    if (ordersResult.success) {
      console.log("Recent orders:", ordersResult.data?.orders);
    }

    // Search for open orders (using configured accountId)
    const openOrdersResult = await client.searchOpenOrders();
    if (openOrdersResult.success) {
      console.log("Open orders:", openOrdersResult.data?.orders);
    }

    // Place a limit order (using configured accountId)
    const limitOrderRequest = {
      contractId: "CON.F.US.ES.Z24",
      type: ORDER_TYPES.LIMIT,
      side: ORDER_SIDES.BID, // Buy
      size: 1,
      limitPrice: 5000.0,
      stopPrice: null,
      trailPrice: null,
      customTag: "limit-order-example",
      linkedOrderId: null,
      // accountId is optional - uses configured accountId (536)
    };

    const limitOrderResult = await client.placeOrder(limitOrderRequest);
    if (limitOrderResult.success) {
      console.log("Limit order placed:", limitOrderResult.data?.orderId);

      // Modify the limit order (using configured accountId)
      const modifyRequest = {
        orderId: limitOrderResult.data!.orderId,
        limitPrice: 4995.0, // Lower the limit price
        // accountId is optional - uses configured accountId (536)
      };

      const modifyResult = await client.modifyOrder(modifyRequest);
      if (modifyResult.success) {
        console.log("Order modified successfully");

        // Cancel the order (using configured accountId)
        const cancelResult = await client.cancelOrder(
          limitOrderResult.data!.orderId
        );
        if (cancelResult.success) {
          console.log("Order cancelled successfully");
        }
      }
    }

    // Search for open positions (using configured accountId)
    const positionsResult = await client.searchPositions();
    if (positionsResult.success) {
      console.log("Open positions:", positionsResult.data?.positions);
    }

    // Search for recent trades (using configured accountId)
    const oneWeekAgo = new Date(
      Date.now() - 7 * 24 * 60 * 60 * 1000
    ).toISOString();
    const tradesResult = await client.searchTrades(oneWeekAgo);
    if (tradesResult.success) {
      console.log("Recent trades:", tradesResult.data?.trades);
    }
  } else {
    console.log("❌ Failed to authenticate");
  }
}

// Example of using environment variables for configuration
async function exampleWithEnvVars() {
  const config: ProjectXConfig = {
    userName: process.env.PROJECTX_USERNAME || "",
    apiKey: process.env.PROJECTX_API_KEY || "",
  };

  if (!config.userName || !config.apiKey) {
    console.error(
      "❌ Missing required environment variables: PROJECTX_USERNAME and PROJECTX_API_KEY"
    );
    return;
  }

  const client = new ProjectXClient(config);

  // Use the ensureAuthenticated method for automatic authentication
  const isAuthenticated = await client.ensureAuthenticated();

  if (isAuthenticated) {
    console.log("✅ Client is authenticated and ready to use");

    // Now you can make authenticated requests
    // Example: const result = await client.searchAccounts(true);
  } else {
    console.log("❌ Failed to authenticate");
  }
}

// Run the example if this file is executed directly
if (import.meta.main) {
  main().catch(console.error);
}

export { main, exampleWithCustomConfig, exampleWithEnvVars };
