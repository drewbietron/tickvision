/**
 * ProjectX Real-time Data Streaming Example
 *
 * This example demonstrates how to use the ProjectX API client
 * to connect to real-time data streams for both user and market data.
 *
 * @see https://gateway.docs.projectx.com/docs/realtime/
 */

import {
  ProjectXClient,
  ORDER_TYPES,
  ORDER_SIDES,
} from "../clients/projectx/index.js";

import type {
  RealTimeEventHandlers,
  UserHubSubscriptionOptions,
  MarketHubSubscriptionOptions,
} from "../clients/projectx/index.js";

async function main() {
  // Create a new ProjectX client instance with configured accountId
  const client = new ProjectXClient({
    userName: "your_username_here",
    apiKey: "your_api_key_here",
    accountId: 536, // Hard-coded account ID for convenience
    timeout: 30000,
  });

  try {
    console.log("🔐 Authenticating with ProjectX API...");

    // Authenticate with the API
    const authResult = await client.authenticate();

    if (authResult.success) {
      console.log("✅ Authentication successful!");
      console.log("Session token:", client.getSessionToken());

      // Set up real-time event handlers
      const eventHandlers: RealTimeEventHandlers = {
        // User Hub Events
        onUserAccount: (data) => {
          console.log("📊 User Account Update:", {
            id: data.id,
            name: data.name,
            balance: data.balance,
            canTrade: data.canTrade,
            timestamp: data.timestamp,
          });
        },

        onUserOrder: (data) => {
          console.log("📋 User Order Update:", {
            id: data.id,
            contractId: data.contractId,
            status: data.status,
            type: data.type,
            side: data.side === 0 ? "BID" : "ASK",
            size: data.size,
            limitPrice: data.limitPrice,
            stopPrice: data.stopPrice,
            timestamp: data.timestamp,
          });
        },

        onUserPosition: (data) => {
          console.log("📈 User Position Update:", {
            id: data.id,
            contractId: data.contractId,
            size: data.size,
            averagePrice: data.averagePrice,
            timestamp: data.timestamp,
          });
        },

        onUserTrade: (data) => {
          console.log("💰 User Trade Update:", {
            id: data.id,
            contractId: data.contractId,
            price: data.price,
            size: data.size,
            side: data.side === 0 ? "BID" : "ASK",
            profitAndLoss: data.profitAndLoss,
            fees: data.fees,
            timestamp: data.timestamp,
          });
        },

        // Market Hub Events
        onQuote: (contractId, data) => {
          console.log("💹 Market Quote:", {
            contractId,
            bid: data.bestBid,
            ask: data.bestAsk,
            last: data.lastPrice,
            volume: data.volume,
            timestamp: data.timestamp,
          });
        },

        onTrade: (contractId, data) => {
          console.log("🔄 Market Trade:", {
            contractId,
            price: data.price,
            size: data.size,
            side: data.side === 0 ? "BID" : "ASK",
            timestamp: data.timestamp,
          });
        },

        onDepth: (contractId, data) => {
          console.log("📊 Market Depth:", {
            contractId,
            bids: data.bids.length,
            asks: data.asks.length,
            bestBid: data.bids[0]?.price,
            bestAsk: data.asks[0]?.price,
            timestamp: data.timestamp,
          });
        },

        // Connection Events
        onConnected: () => {
          console.log("🔗 Real-time connection established");
        },

        onDisconnected: () => {
          console.log("🔌 Real-time connection lost");
        },

        onReconnected: (connectionId) => {
          console.log("🔄 Real-time connection reestablished:", connectionId);
        },

        onError: (error) => {
          console.error("❌ Real-time connection error:", error.message);
        },
      };

      // Set the event handlers
      client.setRealTimeEventHandlers(eventHandlers);

      // Connect to User Hub for real-time user data
      console.log("🔗 Connecting to User Hub...");
      const userHubOptions: UserHubSubscriptionOptions = {
        subscribeAccounts: true,
        subscribeOrders: true,
        subscribePositions: true,
        subscribeTrades: true,
        // accountId is optional - uses configured accountId (536)
      };

      const userHubConnected = await client.connectUserHub(userHubOptions);
      if (userHubConnected) {
        console.log("✅ User Hub connected successfully!");
      } else {
        console.log("❌ Failed to connect to User Hub");
      }

      // Connect to Market Hub for real-time market data
      console.log("🔗 Connecting to Market Hub...");
      const marketHubOptions: MarketHubSubscriptionOptions = {
        contractIds: [
          "CON.F.US.ES.Z24", // E-mini S&P 500
          "CON.F.US.NQ.Z24", // E-mini NASDAQ-100
          "CON.F.US.RTY.Z24", // E-mini Russell 2000
        ],
        subscribeQuotes: true,
        subscribeTrades: true,
        subscribeDepth: true,
      };

      const marketHubConnected = await client.connectMarketHub(
        marketHubOptions
      );
      if (marketHubConnected) {
        console.log("✅ Market Hub connected successfully!");
      } else {
        console.log("❌ Failed to connect to Market Hub");
      }

      // Check connection status
      console.log("📊 Connection Status:");
      console.log(
        "  User Hub:",
        client.getUserHubConnectionStatus() ? "✅ Connected" : "❌ Disconnected"
      );
      console.log(
        "  Market Hub:",
        client.getMarketHubConnectionStatus()
          ? "✅ Connected"
          : "❌ Disconnected"
      );

      // Example: Subscribe to additional contracts
      console.log("📝 Subscribing to additional contracts...");
      try {
        await client.subscribeToContracts(
          ["CON.F.US.YM.Z24"], // E-mini Dow Jones
          { subscribeQuotes: true, subscribeTrades: true }
        );
        console.log("✅ Subscribed to additional contracts");
      } catch (error) {
        console.log("❌ Failed to subscribe to additional contracts:", error);
      }

      // Keep the connection alive for 30 seconds to see real-time data
      console.log("⏰ Keeping connection alive for 30 seconds...");
      await new Promise((resolve) => setTimeout(resolve, 30000));

      // Example: Unsubscribe from contracts
      console.log("📝 Unsubscribing from additional contracts...");
      try {
        await client.unsubscribeFromContracts(["CON.F.US.YM.Z24"], {
          subscribeQuotes: true,
          subscribeTrades: true,
        });
        console.log("✅ Unsubscribed from additional contracts");
      } catch (error) {
        console.log("❌ Failed to unsubscribe from contracts:", error);
      }

      // Disconnect from all hubs
      console.log("🔌 Disconnecting from all hubs...");
      await client.disconnectAllHubs();
      console.log("✅ Disconnected from all hubs");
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

// Example of using real-time data with trading logic
async function realTimeTradingExample() {
  const client = new ProjectXClient({
    userName: "your_username_here",
    apiKey: "your_api_key_here",
    accountId: 536,
  });

  // Authenticate
  const authResult = await client.authenticate();
  if (!authResult.success) {
    console.log("❌ Authentication failed");
    return;
  }

  // Set up event handlers for trading logic
  const tradingEventHandlers: RealTimeEventHandlers = {
    onQuote: (contractId, data) => {
      // Example: Place a limit order when bid/ask spread is tight
      if (data.bestAsk === undefined || data.bestBid === undefined) return;
      const spread = data.bestAsk - data.bestBid;
      const spreadPercent = (spread / data.bestBid) * 100;

      if (spreadPercent < 0.01) {
        // Spread less than 0.01%
        console.log(
          `📊 Tight spread detected for ${contractId}: ${spreadPercent.toFixed(
            4
          )}%`
        );

        // Place a limit order (example - you would add your own logic)
        // client.placeOrder({
        //   contractId,
        //   type: ORDER_TYPES.LIMIT,
        //   side: ORDER_SIDES.BID,
        //   size: 1,
        //   limitPrice: data.bid + 0.25, // Slightly above bid
        // });
      }
    },

    onUserPosition: (data) => {
      // Example: Monitor position P&L
      console.log(
        `📈 Position Update: ${data.contractId} - Size: ${data.size}, Avg Price: ${data.averagePrice}`
      );
    },

    onUserTrade: (data) => {
      // Example: Log all trades
      console.log(
        `💰 Trade Executed: ${data.contractId} - Price: ${data.price}, P&L: ${data.profitAndLoss}`
      );
    },

    onError: (error) => {
      console.error("❌ Trading error:", error.message);
    },
  };

  client.setRealTimeEventHandlers(tradingEventHandlers);

  // Connect to both hubs
  await client.connectUserHub({
    subscribeOrders: true,
    subscribePositions: true,
    subscribeTrades: true,
  });

  await client.connectMarketHub({
    contractIds: ["CON.F.US.ES.Z24"],
    subscribeQuotes: true,
  });

  // Keep running for trading
  console.log("🚀 Real-time trading system active...");
  await new Promise((resolve) => setTimeout(resolve, 60000)); // Run for 1 minute

  await client.disconnectAllHubs();
  client.logout();
}

// Example of market data analysis
async function marketDataAnalysisExample() {
  const client = new ProjectXClient({
    userName: "your_username_here",
    apiKey: "your_api_key_here",
  });

  const authResult = await client.authenticate();
  if (!authResult.success) {
    console.log("❌ Authentication failed");
    return;
  }

  let tradeCount = 0;
  let totalVolume = 0;
  const priceHistory: number[] = [];

  const analysisEventHandlers: RealTimeEventHandlers = {
    onTrade: (contractId, data) => {
      tradeCount++;
      totalVolume += data.size;
      priceHistory.push(data.price);

      // Keep only last 100 prices
      if (priceHistory.length > 100) {
        priceHistory.shift();
      }

      // Calculate moving average
      if (priceHistory.length >= 20) {
        const recentPrices = priceHistory.slice(-20);
        const movingAverage =
          recentPrices.reduce((sum, price) => sum + price, 0) /
          recentPrices.length;

        console.log(`📊 ${contractId} Analysis:`);
        console.log(`  Current Price: ${data.price}`);
        console.log(`  20-period MA: ${movingAverage.toFixed(2)}`);
        console.log(`  Total Trades: ${tradeCount}`);
        console.log(`  Total Volume: ${totalVolume}`);
      }
    },

    onDepth: (contractId, data) => {
      const bidDepth = data.bids.reduce((sum, bid) => sum + bid.size, 0);
      const askDepth = data.asks.reduce((sum, ask) => sum + ask.size, 0);

      console.log(`📊 ${contractId} Depth Analysis:`);
      console.log(`  Bid Depth: ${bidDepth}`);
      console.log(`  Ask Depth: ${askDepth}`);
      console.log(`  Depth Ratio: ${(bidDepth / askDepth).toFixed(2)}`);
    },
  };

  client.setRealTimeEventHandlers(analysisEventHandlers);

  await client.connectMarketHub({
    contractIds: ["CON.F.US.ES.Z24", "CON.F.US.NQ.Z24"],
    subscribeTrades: true,
    subscribeDepth: true,
  });

  console.log("📈 Market data analysis active...");
  await new Promise((resolve) => setTimeout(resolve, 30000)); // Run for 30 seconds

  await client.disconnectAllHubs();
  client.logout();
}

// Run the example if this file is executed directly
if (import.meta.main) {
  main().catch(console.error);
}

export { main, realTimeTradingExample, marketDataAnalysisExample };
