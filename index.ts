import { ProjectXClient } from "./src/clients/projectx";

const client = new ProjectXClient();

// Debug: Check the configuration
// console.log("Client config:", client.getConfig());

// Authenticate first
const authResult = await client.authenticate();

const accounts = await client.searchAccounts(true);
// console.log("Accounts:", accounts);

if (authResult.success) {
  client.setRealTimeEventHandlers({
    onQuote: (contractId, data) => {
      // console.log(`Quote: ${contractId}`, data);

      // Check price after receiving a quote
      const price = client.getCurrentPrice("CON.F.US.ENQ.U25");
      console.log("Current price:", price);
    },
    onUserTrade: (data) => console.log(`Trade: ${data.profitAndLoss}`),
  });

  // Connect to both hubs (now authenticated)
  await client.connectUserHub({ subscribeTrades: true });
  await client.connectMarketHub({
    contractIds: ["CON.F.US.ENQ.U25"],
    subscribeQuotes: true,
  });
} else {
  console.log("❌ Authentication failed:", authResult.error);
}
