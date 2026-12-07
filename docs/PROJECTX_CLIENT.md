# ProjectX Gateway API client

> This is an independent client for the ProjectX Gateway API, written for
> this project. It is not made, endorsed or supported by ProjectX or
> Topstep. Using the API needs your own API subscription and is subject to
> ProjectX's and your firm's terms.

The system trades through this TypeScript client for the ProjectX Gateway
API, which can also be used on its own.

## Features

- 🔐 **API Key Authentication** - Secure authentication using API keys as described in the [ProjectX documentation](https://gateway.docs.projectx.com/docs/getting-started/authenticate/authenticate-api-key)
- 🛡️ **Session Management** - Automatic token storage and renewal
- ⚡ **TypeScript Support** - Full type safety with comprehensive interfaces
- 🚀 **Modern Async/Await** - Clean promise-based API
- 🏥 **Health Checks** - Built-in API connectivity verification
- 🔄 **Automatic Retry** - Handles authentication automatically for subsequent requests
- 📊 **Typed Endpoints** - Type-safe API calls with required parameters
- 🎯 **Optional Account ID** - Configure accountId once and use it across all methods
- 🔗 **Real-time Data Streaming** - Live market data and user updates via SignalR WebSocket connections

## Optional Account ID Configuration

You can configure an `accountId` in the client configuration to avoid passing it to every method call:

```typescript
const client = new ProjectXClient({
  userName: "your_username",
  apiKey: "your_api_key",
  accountId: 536, // Hard-code account ID for convenience
});

// Now you can call methods without specifying accountId
const orders = await client.searchOrders("2024-01-01T00:00:00Z");
const positions = await client.searchPositions();
const trades = await client.searchTrades("2024-01-01T00:00:00Z");

// Or still override it when needed
const otherOrders = await client.searchOrders(
  "2024-01-01T00:00:00Z",
  undefined,
  202
);
```

This makes the API much more convenient to use when working with a single account.

## Real-time Data Streaming

The ProjectX client supports real-time data streaming using SignalR WebSocket connections for both user data and market data. This allows you to receive live updates for accounts, orders, positions, trades, quotes, and market depth.

### User Hub - Real-time User Data

Connect to the user hub to receive live updates for your accounts, orders, positions, and trades:

```typescript
// Set up event handlers
const eventHandlers: RealTimeEventHandlers = {
  onUserAccount: (data) => {
    console.log("Account update:", data);
  },
  onUserOrder: (data) => {
    console.log("Order update:", data);
  },
  onUserPosition: (data) => {
    console.log("Position update:", data);
  },
  onUserTrade: (data) => {
    console.log("Trade update:", data);
  },
  onConnected: () => {
    console.log("Connected to user hub");
  },
  onError: (error) => {
    console.error("Connection error:", error);
  },
};

client.setRealTimeEventHandlers(eventHandlers);

// Connect to user hub
const connected = await client.connectUserHub({
  subscribeAccounts: true,
  subscribeOrders: true,
  subscribePositions: true,
  subscribeTrades: true,
  // accountId is optional - uses configured accountId
});
```

### Market Hub - Real-time Market Data

Connect to the market hub to receive live market data including quotes, trades, and depth:

```typescript
// Set up market data event handlers
const marketHandlers: RealTimeEventHandlers = {
  onQuote: (contractId, data) => {
    console.log(`Quote for ${contractId}:`, data);
  },
  onTrade: (contractId, data) => {
    console.log(`Trade for ${contractId}:`, data);
  },
  onDepth: (contractId, data) => {
    console.log(`Depth for ${contractId}:`, data);
  },
};

client.setRealTimeEventHandlers(marketHandlers);

// Connect to market hub
const connected = await client.connectMarketHub({
  contractIds: ["CON.F.US.ES.Z24", "CON.F.US.NQ.Z24"],
  subscribeQuotes: true,
  subscribeTrades: true,
  subscribeDepth: true,
});
```

### Dynamic Subscription Management

You can dynamically subscribe and unsubscribe from contracts:

```typescript
// Subscribe to additional contracts
await client.subscribeToContracts(["CON.F.US.YM.Z24"], {
  subscribeQuotes: true,
  subscribeTrades: true,
});

// Unsubscribe from contracts
await client.unsubscribeFromContracts(["CON.F.US.YM.Z24"], {
  subscribeQuotes: true,
  subscribeTrades: true,
});
```

### Connection Management

```typescript
// Check connection status
const userConnected = client.getUserHubConnectionStatus();
const marketConnected = client.getMarketHubConnectionStatus();

// Disconnect from specific hubs
await client.disconnectUserHub();
await client.disconnectMarketHub();

// Disconnect from all hubs
await client.disconnectAllHubs();
```

### Real-time Trading Example

```typescript
const tradingHandlers: RealTimeEventHandlers = {
  onQuote: (contractId, data) => {
    // Place orders based on market conditions
    const spread = data.ask - data.bid;
    if (spread < 0.5) {
      console.log(`Tight spread on ${contractId}: ${spread}`);
      // Add your trading logic here
    }
  },

  onUserPosition: (data) => {
    // Monitor position changes
    console.log(`Position: ${data.contractId} - Size: ${data.size}`);
  },

  onUserTrade: (data) => {
    // Log executed trades
    console.log(`Trade: ${data.contractId} - P&L: ${data.profitAndLoss}`);
  },
};

client.setRealTimeEventHandlers(tradingHandlers);
```

For complete examples, see `src/examples/projectx-realtime-example.ts`.

## Installation

```bash
bun install
```

## Quick Start

```typescript
import { ProjectXClient } from "./src/clients/projectx";
import type { ProjectXConfig } from "./src/clients/projectx";

// Create client instance (uses environment variables by default)
const client = new ProjectXClient();

// Or with custom configuration including accountId
const config: ProjectXConfig = {
  userName: "your_username",
  apiKey: "your_api_key",
  accountId: 536, // Optional: hard-code account ID for convenience
  timeout: 30000, // 30 seconds
};
const client = new ProjectXClient(config);

// Authenticate
const authResult = await client.authenticate();
if (authResult.success) {
  console.log("Authenticated! Token:", client.getSessionToken());

  // Search for accounts
  const accountsResult = await client.searchAccounts(true);
  console.log("Active accounts:", accountsResult.data?.accounts);

  // Retrieve historical bars
  const barsResult = await client.retrieveBars({
    contractId: "CON.F.US.RTY.Z24",
    live: false,
    startTime: "2024-12-01T00:00:00Z",
    endTime: "2024-12-31T21:00:00Z",
    unit: 3, // Hour
    unitNumber: 1,
    limit: 7,
    includePartialBar: false,
  });
  console.log("Historical bars:", barsResult.data?.bars);

  // Search for contracts
  const contractsResult = await client.searchContracts("NQ", false);
  console.log("Contracts:", contractsResult.data?.contracts);

  // Search for contract by ID
  const contractResult = await client.searchContractById("CON.F.US.ENQ.H25");
  console.log("Contract details:", contractResult.data?.contracts);

  // Search for orders (accountId optional if configured)
  const ordersResult = await client.searchOrders("2024-12-30T16:48:16.003Z");
  console.log("Orders:", ordersResult.data?.orders);

  // Place a market order (accountId optional if configured)
  const orderResult = await client.placeOrder({
    contractId: "CON.F.US.DA6.M25",
    type: 2, // Market order
    side: 1, // Sell
    size: 1,
  });
  console.log("Order placed:", orderResult.data?.orderId);

  // Search for positions (accountId optional if configured)
  const positionsResult = await client.searchPositions();
  console.log("Open positions:", positionsResult.data?.positions);

  // Search for trades (accountId optional if configured)
  const tradesResult = await client.searchTrades("2025-01-20T15:47:39.882Z");
  console.log("Trades:", tradesResult.data?.trades);
}
```

## Environment Variables

The client uses environment variables by default:

```bash
export TOPSTEP_USERNAME="your_username"
export TOPSTEP_API_KEY="your_api_key"
export TOPSTEP_ACCOUNT_ID="536"  # Optional: hard-code account ID
```

Or you can use the legacy variable names:

```bash
export PROJECTX_USERNAME="your_username"
export PROJECTX_API_KEY="your_api_key"
export PROJECTX_ACCOUNT_ID="536"  # Optional: hard-code account ID
```

## API Reference

### ProjectXClient

#### Constructor

```typescript
new ProjectXClient(config?: ProjectXConfig)
```

#### Methods

##### `authenticate(): Promise<ApiResponse<AuthResponse>>`

Authenticates with the ProjectX API using the provided credentials.

##### `ensureAuthenticated(): Promise<boolean>`

Ensures the client is authenticated, performing authentication if necessary.

##### `searchAccounts(onlyActiveAccounts: boolean): Promise<ApiResponse<SearchAccountsResponse>>`

Searches for accounts. See [Account Search documentation](https://gateway.docs.projectx.com/docs/api-reference/account/search-accounts).

##### `retrieveBars(params: RetrieveBarsRequest): Promise<ApiResponse<RetrieveBarsResponse>>`

Retrieves historical market data bars. See [Retrieve Bars documentation](https://gateway.docs.projectx.com/docs/api-reference/market-data/retrieve-bars).

##### `searchContracts(searchText: string, live: boolean): Promise<ApiResponse<SearchContractsResponse>>`

Searches for contracts by text. See [Search Contracts documentation](https://gateway.docs.projectx.com/docs/api-reference/market-data/search-contracts).

##### `searchContractById(contractId: string): Promise<ApiResponse<SearchContractByIdResponse>>`

Searches for a specific contract by ID. See [Search Contract by ID documentation](https://gateway.docs.projectx.com/docs/api-reference/market-data/search-contracts-by-id).

##### `searchOrders(startTimestamp: string, endTimestamp?: string, accountId?: number): Promise<ApiResponse<SearchOrdersResponse>>`

Searches for orders within a time range. See [Order Search documentation](https://gateway.docs.projectx.com/docs/api-reference/order/order-search).

##### `searchOpenOrders(accountId?: number): Promise<ApiResponse<SearchOpenOrdersResponse>>`

Searches for open orders. See [Search Open Orders documentation](https://gateway.docs.projectx.com/docs/api-reference/order/order-search-open).

##### `placeOrder(params: Omit<PlaceOrderRequest, 'accountId'> & { accountId?: number }): Promise<ApiResponse<PlaceOrderResponse>>`

Places an order. See [Place Order documentation](https://gateway.docs.projectx.com/docs/api-reference/order/order-place).

##### `cancelOrder(orderId: number, accountId?: number): Promise<ApiResponse<CancelOrderResponse>>`

Cancels an order. See [Cancel Order documentation](https://gateway.docs.projectx.com/docs/api-reference/order/order-cancel).

##### `modifyOrder(params: Omit<ModifyOrderRequest, 'accountId'> & { accountId?: number }): Promise<ApiResponse<ModifyOrderResponse>>`

Modifies an open order. See [Modify Order documentation](https://gateway.docs.projectx.com/docs/api-reference/order/order-modify).

##### `closePosition(contractId: string, accountId?: number): Promise<ApiResponse<ClosePositionResponse>>`

Closes a position completely. See [Close Positions documentation](https://gateway.docs.projectx.com/docs/api-reference/positions/close-positions).

##### `partialClosePosition(contractId: string, size: number, accountId?: number): Promise<ApiResponse<PartialClosePositionResponse>>`

Partially closes a position. See [Partially Close Positions documentation](https://gateway.docs.projectx.com/docs/api-reference/positions/close-positions-partial).

##### `searchPositions(accountId?: number): Promise<ApiResponse<SearchPositionsResponse>>`

Searches for open positions. See [Search Positions documentation](https://gateway.docs.projectx.com/docs/api-reference/positions/search-open-positions).

##### `searchTrades(startTimestamp: string, endTimestamp?: string, accountId?: number): Promise<ApiResponse<SearchTradesResponse>>`

Searches for trades within a time range. See [Trade Search documentation](https://gateway.docs.projectx.com/docs/api-reference/trade/trade-search).

##### `callEndpoint<T>(endpoint: ProjectXEndpoint): Promise<ApiResponse<T>>`

Makes a typed request to any ProjectX endpoint with required parameters.

##### `authenticatedRequest<T>(endpoint: string, options?: RequestInit): Promise<ApiResponse<T>>`

Makes a generic authenticated request to any API endpoint.

##### `getSessionToken(): string | null`

Returns the current session token.

##### `isAuthenticated(): boolean`

Checks if the client is currently authenticated.

##### `logout(): void`

Clears the current session token.

##### `healthCheck(): Promise<ApiResponse<any>>`

Performs a health check on the API.

### Real-time Data Streaming Methods

##### `setRealTimeEventHandlers(handlers: RealTimeEventHandlers): void`

Sets up event handlers for real-time data streams.

##### `connectUserHub(options?: UserHubSubscriptionOptions): Promise<boolean>`

Connects to the user hub for real-time user data (accounts, orders, positions, trades). See [Real-time Data documentation](https://gateway.docs.projectx.com/docs/realtime/).

##### `connectMarketHub(options: MarketHubSubscriptionOptions): Promise<boolean>`

Connects to the market hub for real-time market data (quotes, trades, depth). See [Real-time Data documentation](https://gateway.docs.projectx.com/docs/realtime/).

##### `disconnectUserHub(): Promise<void>`

Disconnects from the user hub.

##### `disconnectMarketHub(): Promise<void>`

Disconnects from the market hub.

##### `disconnectAllHubs(): Promise<void>`

Disconnects from all real-time hubs.

##### `getUserHubConnectionStatus(): boolean`

Returns the connection status of the user hub.

##### `getMarketHubConnectionStatus(): boolean`

Returns the connection status of the market hub.

##### `subscribeToContracts(contractIds: string[], options?: Partial<MarketHubSubscriptionOptions>): Promise<void>`

Subscribes to additional contracts in the market hub.

##### `unsubscribeFromContracts(contractIds: string[], options?: Partial<MarketHubSubscriptionOptions>): Promise<void>`

Unsubscribes from contracts in the market hub.

### Data Types

#### Account Search

```typescript
interface SearchAccountsRequest {
  onlyActiveAccounts: boolean;
}

interface SearchAccountsResponse {
  accounts: Account[];
  success: boolean;
  errorCode: number;
  errorMessage: string | null;
}

interface Account {
  id: number;
  name: string;
  balance: number;
  canTrade: boolean;
  isVisible: boolean;
}
```

#### Market Data

```typescript
interface RetrieveBarsRequest {
  contractId: string;
  live: boolean;
  startTime: string; // datetime
  endTime: string; // datetime
  unit: number; // 1=Second, 2=Minute, 3=Hour, 4=Day, 5=Week, 6=Month
  unitNumber: number;
  limit: number;
  includePartialBar: boolean;
}

interface RetrieveBarsResponse {
  bars: Bar[];
  success: boolean;
  errorCode: number;
  errorMessage: string | null;
}

interface Bar {
  t: string; // timestamp
  o: number; // open
  h: number; // high
  l: number; // low
  c: number; // close
  v: number; // volume
}
```

#### Contract Search

```typescript
interface SearchContractsRequest {
  searchText: string;
  live: boolean;
}

interface SearchContractsResponse {
  contracts: Contract[];
  success: boolean;
  errorCode: number;
  errorMessage: string | null;
}

interface SearchContractByIdRequest {
  contractId: string;
}

interface SearchContractByIdResponse {
  contracts: Contract[];
  success: boolean;
  errorCode: number;
  errorMessage: string | null;
}

interface Contract {
  id: string;
  name: string;
  description: string;
  tickSize: number;
  tickValue: number;
  activeContract: boolean;
}
```

#### Order Management

```typescript
// Order Type Constants
const ORDER_TYPES = {
  LIMIT: 1,
  MARKET: 2,
  STOP: 4,
  TRAILING_STOP: 5,
  JOIN_BID: 6,
  JOIN_ASK: 7,
} as const;

// Order Side Constants
const ORDER_SIDES = {
  BID: 0, // Buy
  ASK: 1, // Sell
} as const;

interface Order {
  id: number;
  accountId: number;
  contractId: string;
  creationTimestamp: string;
  updateTimestamp: string | null;
  status: number;
  type: number;
  side: number;
  size: number;
  limitPrice: number | null;
  stopPrice: number | null;
}

// Order Search
interface SearchOrdersRequest {
  accountId: number;
  startTimestamp: string;
  endTimestamp?: string;
}

interface SearchOpenOrdersRequest {
  accountId: number;
}

interface SearchOrdersResponse {
  orders: Order[];
  success: boolean;
  errorCode: number;
  errorMessage: string | null;
}

// Order Placement
interface PlaceOrderRequest {
  accountId: number;
  contractId: string;
  type: number;
  side: number;
  size: number;
  limitPrice?: number | null;
  stopPrice?: number | null;
  trailPrice?: number | null;
  customTag?: string | null;
  linkedOrderId?: number | null;
}

interface PlaceOrderResponse {
  orderId: number;
  success: boolean;
  errorCode: number;
  errorMessage: string | null;
}

// Order Cancellation
interface CancelOrderRequest {
  accountId: number;
  orderId: number;
}

interface CancelOrderResponse {
  success: boolean;
  errorCode: number;
  errorMessage: string | null;
}

// Order Modification
interface ModifyOrderRequest {
  accountId: number;
  orderId: number;
  size?: number | null;
  limitPrice?: number | null;
  stopPrice?: number | null;
  trailPrice?: number | null;
}

interface ModifyOrderResponse {
  success: boolean;
  errorCode: number;
  errorMessage: string | null;
}
```

#### Position Management

```typescript
interface Position {
  id: number;
  accountId: number;
  contractId: string;
  creationTimestamp: string;
  type: number;
  size: number;
  averagePrice: number;
}

// Position Operations
interface ClosePositionRequest {
  accountId: number;
  contractId: string;
}

interface PartialClosePositionRequest {
  accountId: number;
  contractId: string;
  size: number;
}

interface SearchPositionsRequest {
  accountId: number;
}

interface ClosePositionResponse {
  success: boolean;
  errorCode: number;
  errorMessage: string | null;
}

interface PartialClosePositionResponse {
  success: boolean;
  errorCode: number;
  errorMessage: string | null;
}

interface SearchPositionsResponse {
  positions: Position[];
  success: boolean;
  errorCode: number;
  errorMessage: string | null;
}
```

#### Trade Management

```typescript
interface Trade {
  id: number;
  accountId: number;
  contractId: string;
  creationTimestamp: string;
  price: number;
  profitAndLoss: number | null; // null indicates a half-turn trade
  fees: number;
  side: number; // 0 = Bid (buy), 1 = Ask (sell)
  size: number;
  voided: boolean;
  orderId: number;
}

interface SearchTradesRequest {
  accountId: number;
  startTimestamp: string;
  endTimestamp?: string;
}

interface SearchTradesResponse {
  trades: Trade[];
  success: boolean;
  errorCode: number;
  errorMessage: string | null;
}
```

#### Real-time Data Types

```typescript
// Real-time Market Data
interface RealTimeQuote {
  contractId: string;
  bid: number;
  ask: number;
  last: number;
  volume: number;
  timestamp: string;
}

interface RealTimeTrade {
  contractId: string;
  price: number;
  size: number;
  side: number; // 0 = Bid (buy), 1 = Ask (sell)
  timestamp: string;
}

interface RealTimeDepth {
  contractId: string;
  bids: Array<{ price: number; size: number }>;
  asks: Array<{ price: number; size: number }>;
  timestamp: string;
}

// Real-time User Data
interface RealTimeUserAccount {
  id: number;
  name: string;
  balance: number;
  canTrade: boolean;
  isVisible: boolean;
  timestamp: string;
}

interface RealTimeUserOrder {
  id: number;
  accountId: number;
  contractId: string;
  creationTimestamp: string;
  updateTimestamp: string | null;
  status: number;
  type: number;
  side: number;
  size: number;
  limitPrice: number | null;
  stopPrice: number | null;
  timestamp: string;
}

interface RealTimeUserPosition {
  id: number;
  accountId: number;
  contractId: string;
  creationTimestamp: string;
  type: number;
  size: number;
  averagePrice: number;
  timestamp: string;
}

interface RealTimeUserTrade {
  id: number;
  accountId: number;
  contractId: string;
  creationTimestamp: string;
  price: number;
  profitAndLoss: number | null;
  fees: number;
  side: number;
  size: number;
  voided: boolean;
  orderId: number;
  timestamp: string;
}

// Event Handlers
interface RealTimeEventHandlers {
  // User Hub Events
  onUserAccount?: (data: RealTimeUserAccount) => void;
  onUserOrder?: (data: RealTimeUserOrder) => void;
  onUserPosition?: (data: RealTimeUserPosition) => void;
  onUserTrade?: (data: RealTimeUserTrade) => void;

  // Market Hub Events
  onQuote?: (contractId: string, data: RealTimeQuote) => void;
  onTrade?: (contractId: string, data: RealTimeTrade) => void;
  onDepth?: (contractId: string, data: RealTimeDepth) => void;

  // Connection Events
  onConnected?: () => void;
  onDisconnected?: () => void;
  onReconnected?: (connectionId: string) => void;
  onError?: (error: Error) => void;
}

// Subscription Options
interface UserHubSubscriptionOptions {
  accountId?: number; // Uses configured accountId if not provided
  subscribeAccounts?: boolean;
  subscribeOrders?: boolean;
  subscribePositions?: boolean;
  subscribeTrades?: boolean;
}

interface MarketHubSubscriptionOptions {
  contractIds: string[];
  subscribeQuotes?: boolean;
  subscribeTrades?: boolean;
  subscribeDepth?: boolean;
}
```

## Examples

See `src/examples/projectx-example.ts` for complete usage examples including:

- Basic authentication and account search
- Historical market data retrieval
- Custom configuration usage
- Environment variable configuration

See `src/examples/projectx-realtime-example.ts` for real-time data streaming examples including:

- User hub connection and event handling
- Market hub connection and event handling
- Dynamic subscription management
- Real-time trading logic examples
- Market data analysis examples

## Running Examples

```bash
# Run the main example (uses environment variables)
bun run src/examples/projectx-example.ts

# Run the real-time data streaming example
bun run src/examples/projectx-realtime-example.ts

# Run with environment variables
TOPSTEP_USERNAME=your_username TOPSTEP_API_KEY=your_key bun run src/examples/projectx-example.ts
```

## Project Structure

See [ARCHITECTURE.md](ARCHITECTURE.md#layout) for the full layout.
The client itself is in `src/clients/projectx/`, with examples in
`src/examples/`.

## Documentation

This client implements the authentication flow and API endpoints described in the [ProjectX Gateway API documentation](https://gateway.docs.projectx.com/docs/getting-started/authenticate/authenticate-api-key).

### Supported Endpoints

- **Account Search** - [Documentation](https://gateway.docs.projectx.com/docs/api-reference/account/search-accounts)
- **Retrieve Bars** - [Documentation](https://gateway.docs.projectx.com/docs/api-reference/market-data/retrieve-bars)
- **Search Contracts** - [Documentation](https://gateway.docs.projectx.com/docs/api-reference/market-data/search-contracts)
- **Search Contract by ID** - [Documentation](https://gateway.docs.projectx.com/docs/api-reference/market-data/search-contracts-by-id)
- **Search Orders** - [Documentation](https://gateway.docs.projectx.com/docs/api-reference/order/order-search)
- **Search Open Orders** - [Documentation](https://gateway.docs.projectx.com/docs/api-reference/order/order-search-open)
- **Place Order** - [Documentation](https://gateway.docs.projectx.com/docs/api-reference/order/order-place)
- **Cancel Order** - [Documentation](https://gateway.docs.projectx.com/docs/api-reference/order/order-cancel)
- **Modify Order** - [Documentation](https://gateway.docs.projectx.com/docs/api-reference/order/order-modify)
- **Close Position** - [Documentation](https://gateway.docs.projectx.com/docs/api-reference/positions/close-positions)
- **Partially Close Position** - [Documentation](https://gateway.docs.projectx.com/docs/api-reference/positions/close-positions-partial)
- **Search Positions** - [Documentation](https://gateway.docs.projectx.com/docs/api-reference/positions/search-open-positions)
- **Search Trades** - [Documentation](https://gateway.docs.projectx.com/docs/api-reference/trade/trade-search)

## License

MIT, like the rest of this repository. See [LICENSE](../LICENSE).
