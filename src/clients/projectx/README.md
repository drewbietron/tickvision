# ProjectX Gateway API Client

This client provides programmatic access to the ProjectX Gateway API for prop trading operations.
It is designed for use as a tool capability in agent networks, enabling agents to:

- Query account and market data
- Manage orders and positions
- Stream real-time market/user data

Each method below is documented with its capability, input requirements, and when an agent should invoke it.

---

## CAPABILITY DESCRIPTIONS

### 1. `authenticate()`

- **Capability:** Authenticates the client using API key and username.
- **When to use:** Before any other action that requires a session token.

### 2. `searchAccounts(onlyActiveAccounts: boolean)`

- **Capability:** Lists all trading accounts for the user.
- **When to use:** When an agent needs to enumerate available accounts or check account status.

### 3. `retrieveBars(params: RetrieveBarsRequest)`

- **Capability:** Fetches historical price bars (OHLCV) for a contract.
- **When to use:** For backtesting, analytics, or when an agent needs historical market data.

### 4. `searchContracts(searchText: string, live: boolean)`

- **Capability:** Searches for tradable contracts by symbol or name.
- **When to use:** When an agent needs to discover contract IDs for trading or data requests.

### 5. `searchContractById(contractId: string)`

- **Capability:** Retrieves details for a specific contract.
- **When to use:** When an agent needs metadata for a known contract ID.

### 6. `searchOrders(startTimestamp, endTimestamp?, accountId?)`

- **Capability:** Lists orders for an account in a time range.
- **When to use:** For order history, monitoring, or compliance checks.

### 7. `searchOpenOrders(accountId?)`

- **Capability:** Lists all currently open (active) orders for an account.
- **When to use:** Before placing/cancelling orders, or to monitor working orders.

### 8. `placeOrder(params)`

- **Capability:** Places a new order (market, limit, stop, etc.) for a contract.
- **When to use:** When an agent needs to initiate a trade.

### 9. `cancelOrder(orderId, accountId?)`

- **Capability:** Cancels an existing order.
- **When to use:** To manage risk, exit a position, or correct an error.

### 10. `modifyOrder(params)`

- **Capability:** Modifies an existing open order (size, price, etc.).
- **When to use:** To adjust an order in response to market changes.

### 11. `closePosition(contractId, accountId?)`

- **Capability:** Closes an open position for a contract.
- **When to use:** To exit a trade or flatten risk.

### 12. `partialClosePosition(contractId, size, accountId?)`

- **Capability:** Closes part of an open position.
- **When to use:** For partial profit-taking or risk reduction.

### 13. `searchPositions(accountId?)`

- **Capability:** Lists all open positions for an account.
- **When to use:** For risk monitoring, P&L calculation, or compliance.

### 14. `searchTrades(startTimestamp, endTimestamp?, accountId?)`

- **Capability:** Lists all executed trades for an account in a time range.
- **When to use:** For trade history, analytics, or reporting.

### 15. `healthCheck()`

- **Capability:** Checks API health/status.
- **When to use:** For diagnostics or before starting a trading session.

### 16. Real-time Streaming (`connectUserHub`, `connectMarketHub`, `setRealTimeEventHandlers`, etc.)

- **Capability:** Subscribes to real-time market data (quotes, trades, depth) and user data (orders, positions, trades).
- **When to use:** For live trading, monitoring, or event-driven strategies.

---

## USAGE NOTES FOR AGENTS

- All methods return a Promise with a standardized ApiResponse.
- Most methods require authentication; call `authenticate()` first.
- For order/position management, `accountId` is required (can be set in config or per-call).
- Real-time methods require event handler setup and explicit connection.
- All endpoints are type-safe and return rich metadata for agent reasoning.

See individual method JSDoc for parameter details and examples.
