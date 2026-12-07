/**
 * ProjectX Gateway API Client
 *
 * A TypeScript client for the ProjectX Gateway API, providing authentication
 * and session management for prop firm trader operations.
 *
 * @see https://gateway.docs.projectx.com/docs/getting-started/authenticate/authenticate-api-key
 */

import {
  HubConnectionBuilder,
  HttpTransportType,
  HubConnection,
  LogLevel,
} from "@microsoft/signalr";

// Configuration interface
export interface ProjectXConfig {
  userName: string;
  apiKey: string;
  accountId?: number;
  timeout?: number;
}

// Authentication response types
export interface AuthResponse {
  token: string;
  success: boolean;
  errorCode: number;
  errorMessage: string | null;
}

export interface AuthRequest {
  userName: string;
  apiKey: string;
}

// Generic API response wrapper
export interface ApiResponse<T = any> {
  success: boolean;
  data?: T;
  error?: string;
  errorCode?: number;
  status?: number; // HTTP status, when the request reached the server
}

// Account Types
export interface Account {
  id: number;
  name: string;
  balance: number;
  canTrade: boolean;
  isVisible: boolean;
}

export interface SearchAccountsRequest {
  onlyActiveAccounts: boolean;
}

export interface SearchAccountsResponse {
  accounts: Account[];
  success: boolean;
  errorCode: number;
  errorMessage: string | null;
}

// Market Data Types
export interface Bar {
  t: string; // timestamp
  o: number; // open
  h: number; // high
  l: number; // low
  c: number; // close
  v: number; // volume
}

export interface RetrieveBarsRequest {
  contractId: string;
  live: boolean;
  startTime: string; // datetime
  endTime: string; // datetime
  unit: number; // 1=Second, 2=Minute, 3=Hour, 4=Day, 5=Week, 6=Month
  unitNumber: number;
  limit: number;
  includePartialBar: boolean;
}

export interface RetrieveBarsResponse {
  bars: Bar[];
  success: boolean;
  errorCode: number;
  errorMessage: string | null;
}

// Contract Types
export interface Contract {
  id: string;
  name: string;
  description: string;
  tickSize: number;
  tickValue: number;
  activeContract: boolean;
  symbolId?: string;
}

export interface SearchContractsRequest {
  searchText: string;
  live: boolean;
}

export interface SearchContractsResponse {
  contracts: Contract[];
  success: boolean;
  errorCode: number;
  errorMessage: string | null;
}

export interface SearchContractByIdRequest {
  contractId: string;
}

export interface SearchContractByIdResponse {
  contracts: Contract[];
  success: boolean;
  errorCode: number;
  errorMessage: string | null;
}

// Order Types
export interface Order {
  id: number;
  accountId: number;
  contractId: string;
  creationTimestamp: string;
  updateTimestamp: string | null;
  status: number; // Order status code
  type: number; // Order type code
  side: number; // 0 = Bid (buy), 1 = Ask (sell)
  size: number;
  limitPrice: number | null;
  stopPrice: number | null;
  fillVolume?: number;
  filledPrice?: number | null;
  customTag?: string | null;
}

// Order Status Constants
export const ORDER_STATUS = {
  NONE: 0,
  OPEN: 1,
  FILLED: 2,
  CANCELLED: 3,
  EXPIRED: 4,
  REJECTED: 5,
  PENDING: 6,
} as const;

// Position Type Constants
export const POSITION_TYPES = {
  UNDEFINED: 0,
  LONG: 1,
  SHORT: 2,
} as const;

// Order Type Constants
export const ORDER_TYPES = {
  LIMIT: 1,
  MARKET: 2,
  STOP: 4,
  TRAILING_STOP: 5,
  JOIN_BID: 6,
  JOIN_ASK: 7,
} as const;

// Order Side Constants
export const ORDER_SIDES = {
  BID: 0, // Buy
  ASK: 1, // Sell
} as const;

// Order Search Types
export interface SearchOrdersRequest {
  accountId: number;
  startTimestamp: string; // datetime
  endTimestamp?: string; // datetime (optional)
}

export interface SearchOrdersResponse {
  orders: Order[];
  success: boolean;
  errorCode: number;
  errorMessage: string | null;
}

export interface SearchOpenOrdersRequest {
  accountId: number;
}

export interface SearchOpenOrdersResponse {
  orders: Order[];
  success: boolean;
  errorCode: number;
  errorMessage: string | null;
}

// Order Placement Types
export interface PlaceOrderRequest {
  accountId: number;
  contractId: string;
  type: number; // Order type from ORDER_TYPES
  side: number; // Order side from ORDER_SIDES
  size: number;
  limitPrice?: number | null;
  stopPrice?: number | null;
  trailPrice?: number | null;
  customTag?: string | null;
  linkedOrderId?: number | null;
  // Brackets are only accepted when the account uses Auto OCO Brackets
  stopLossBracket?: OrderBracket | null;
  takeProfitBracket?: OrderBracket | null;
}

export interface OrderBracket {
  ticks: number; // Signed distance from the fill price, in ticks
  type: number; // Order type from ORDER_TYPES
}

export interface PlaceOrderResponse {
  orderId: number;
  success: boolean;
  errorCode: number;
  errorMessage: string | null;
}

// Order Cancellation Types
export interface CancelOrderRequest {
  accountId: number;
  orderId: number;
}

export interface CancelOrderResponse {
  success: boolean;
  errorCode: number;
  errorMessage: string | null;
}

// Order Modification Types
export interface ModifyOrderRequest {
  accountId: number;
  orderId: number;
  size?: number | null;
  limitPrice?: number | null;
  stopPrice?: number | null;
  trailPrice?: number | null;
}

export interface ModifyOrderResponse {
  success: boolean;
  errorCode: number;
  errorMessage: string | null;
}

// Position Types
export interface Position {
  id: number;
  accountId: number;
  contractId: string;
  creationTimestamp: string;
  type: number;
  size: number;
  averagePrice: number;
}

// Position Management Types
export interface ClosePositionRequest {
  accountId: number;
  contractId: string;
}

export interface ClosePositionResponse {
  success: boolean;
  errorCode: number;
  errorMessage: string | null;
}

export interface PartialClosePositionRequest {
  accountId: number;
  contractId: string;
  size: number;
}

export interface PartialClosePositionResponse {
  success: boolean;
  errorCode: number;
  errorMessage: string | null;
}

export interface SearchPositionsRequest {
  accountId: number;
}

export interface SearchPositionsResponse {
  positions: Position[];
  success: boolean;
  errorCode: number;
  errorMessage: string | null;
}

// Trade Types
export interface Trade {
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

export interface SearchTradesRequest {
  accountId: number;
  startTimestamp: string; // datetime
  endTimestamp?: string; // datetime (optional)
}

export interface SearchTradesResponse {
  trades: Trade[];
  success: boolean;
  errorCode: number;
  errorMessage: string | null;
}

// Real-time Data Types
export interface RealTimeQuote {
  symbol: string;
  symbolName: string;
  lastPrice?: number;
  bestBid?: number;
  bestAsk?: number;
  change?: number;
  changePercent?: number;
  open?: number;
  high?: number;
  low?: number;
  volume?: number;
  lastUpdated: string;
  timestamp: string;
}

export interface RealTimeTrade {
  contractId: string;
  price: number;
  size: number;
  side: number; // 0 = Bid (buy), 1 = Ask (sell)
  timestamp: string;
}

export interface RealTimeDepth {
  contractId: string;
  bids: Array<{ price: number; size: number }>;
  asks: Array<{ price: number; size: number }>;
  timestamp: string;
}

export interface RealTimeUserAccount {
  id: number;
  name: string;
  balance: number;
  canTrade: boolean;
  isVisible: boolean;
  timestamp: string;
}

export interface RealTimeUserOrder {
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
  fillVolume?: number;
  filledPrice?: number | null;
  customTag?: string | null;
  timestamp: string;
}

export interface RealTimeUserPosition {
  id: number;
  accountId: number;
  contractId: string;
  creationTimestamp: string;
  type: number;
  size: number;
  averagePrice: number;
  timestamp: string;
}

export interface RealTimeUserTrade {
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

// Real-time Event Handlers
export interface RealTimeEventHandlers {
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

// Real-time Subscription Options
export interface UserHubSubscriptionOptions {
  subscribeAccounts?: boolean;
  subscribeOrders?: boolean;
  subscribePositions?: boolean;
  subscribeTrades?: boolean;
}

export interface MarketHubSubscriptionOptions {
  contractIds: string[];
  subscribeQuotes?: boolean;
  subscribeTrades?: boolean;
  subscribeDepth?: boolean;
}

// Endpoint definitions with their required parameters
export type ProjectXEndpoint =
  | { type: "searchAccounts"; params: SearchAccountsRequest }
  | { type: "retrieveBars"; params: RetrieveBarsRequest }
  | { type: "searchContracts"; params: SearchContractsRequest }
  | { type: "searchContractById"; params: SearchContractByIdRequest }
  | { type: "searchOrders"; params: SearchOrdersRequest }
  | { type: "searchOpenOrders"; params: SearchOpenOrdersRequest }
  | { type: "placeOrder"; params: PlaceOrderRequest }
  | { type: "cancelOrder"; params: CancelOrderRequest }
  | { type: "modifyOrder"; params: ModifyOrderRequest }
  | { type: "closePosition"; params: ClosePositionRequest }
  | { type: "partialClosePosition"; params: PartialClosePositionRequest }
  | { type: "searchPositions"; params: SearchPositionsRequest }
  | { type: "searchTrades"; params: SearchTradesRequest };

// Endpoint URL mapping
const ENDPOINT_URLS: Record<ProjectXEndpoint["type"], string> = {
  searchAccounts: "/api/Account/search",
  retrieveBars: "/api/History/retrieveBars",
  searchContracts: "/api/Contract/search",
  searchContractById: "/api/Contract/searchById",
  searchOrders: "/api/Order/search",
  searchOpenOrders: "/api/Order/searchOpen",
  placeOrder: "/api/Order/place",
  cancelOrder: "/api/Order/cancel",
  modifyOrder: "/api/Order/modify",
  closePosition: "/api/Position/closeContract",
  partialClosePosition: "/api/Position/partialCloseContract",
  searchPositions: "/api/Position/searchOpen",
  searchTrades: "/api/Trade/search",
};

const baseConfig: ProjectXConfig = {
  userName: Bun.env.TOPSTEP_USERNAME!,
  apiKey: Bun.env.TOPSTEP_API_KEY!,
  accountId: Bun.env.TOPSTEP_ACCOUNT_ID
    ? (() => {
        const parsed = parseInt(Bun.env.TOPSTEP_ACCOUNT_ID!);
        if (isNaN(parsed)) {
          console.warn(
            `Warning: TOPSTEP_ACCOUNT_ID environment variable "${Bun.env.TOPSTEP_ACCOUNT_ID}" is not a valid number. Account ID will not be configured.`
          );
          return undefined;
        }
        return parsed;
      })()
    : undefined,
};

export class ProjectXClient {
  private config: ProjectXConfig;
  private sessionToken: string | null = null;
  private baseUrl: string;
  private realtimeUrl: string;

  // Real-time connections
  private userHubConnection: HubConnection | null = null;
  private marketHubConnection: HubConnection | null = null;
  private eventHandlers: RealTimeEventHandlers = {};
  private isUserHubConnected: boolean = false;
  private isMarketHubConnected: boolean = false;

  // Simple quote storage
  private latestQuotes: Map<string, RealTimeQuote> = new Map();

  constructor(config?: ProjectXConfig) {
    this.config = {
      timeout: 30000,
      ...baseConfig,
      ...config,
    };
    this.baseUrl = "https://api.topstepx.com";
    this.realtimeUrl = "https://rtc.topstepx.com";
  }

  /**
   * Get the current session token
   */
  getSessionToken(): string | null {
    return this.sessionToken;
  }

  /**
   * Get the current configuration (for debugging)
   */
  getConfig(): ProjectXConfig {
    return { ...this.config };
  }

  /**
   * Check if the client is authenticated
   */
  isAuthenticated(): boolean {
    return this.sessionToken !== null;
  }

  /**
   * Clear the current session token
   */
  logout(): void {
    this.sessionToken = null;
  }

  /**
   * Make an authenticated HTTP request to the ProjectX API
   */
  private async request<T>(
    endpoint: string,
    options: RequestInit = {}
  ): Promise<ApiResponse<T>> {
    const url = `${this.baseUrl}${endpoint}`;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      accept: "text/plain",
      ...(options.headers as Record<string, string>),
    };

    // Add authorization header if we have a session token
    if (this.sessionToken) {
      headers["Authorization"] = `Bearer ${this.sessionToken}`;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.config.timeout);

    try {
      const response = await fetch(url, {
        ...options,
        headers,
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        // The body may be JSON, "null" (a rate limit answers with it), or empty.
        const errorData: unknown = await response.json().catch(() => null);
        const message =
          errorData && typeof errorData === "object" && typeof (errorData as { errorMessage?: unknown }).errorMessage === "string"
            ? (errorData as { errorMessage: string }).errorMessage
            : "";
        return {
          success: false,
          error: `ProjectX API Error: ${message || `HTTP ${response.status}: ${response.statusText}`}`,
          status: response.status,
        };
      }

      const data = (await response.json()) as T;
      return {
        success: true,
        data,
        status: response.status,
      };
    } catch (error) {
      clearTimeout(timeoutId);
      if (error instanceof Error) {
        return {
          success: false,
          error: `ProjectX API Error: ${error.message}`,
        };
      }
      return {
        success: false,
        error: "ProjectX API Error: Unknown error occurred",
      };
    }
  }

  /**
   * Authenticate with the ProjectX API using API key
   *
   * This method implements the authentication flow described in the documentation:
   * https://gateway.docs.projectx.com/docs/getting-started/authenticate/authenticate-api-key
   *
   * @returns Promise<ApiResponse<AuthResponse>> - Authentication response with session token
   */
  async authenticate(): Promise<ApiResponse<AuthResponse>> {
    const authRequest: AuthRequest = {
      userName: this.config.userName,
      apiKey: this.config.apiKey,
    };

    const response = await this.request<AuthResponse>("/api/Auth/loginKey", {
      method: "POST",
      body: JSON.stringify(authRequest),
    });

    if (response.success && response.data) {
      const authResponse = response.data;

      // Check if authentication was successful (errorCode 0 indicates success)
      if (authResponse.success && authResponse.errorCode === 0) {
        this.sessionToken = authResponse.token;
        return {
          success: true,
          data: authResponse,
        };
      } else {
        return {
          success: false,
          error: authResponse.errorMessage || "Authentication failed",
          errorCode: authResponse.errorCode,
        };
      }
    }

    return response;
  }

  /**
   * Ensure the client is authenticated, performing authentication if necessary
   *
   * @returns Promise<boolean> - True if authenticated, false if authentication failed
   */
  async ensureAuthenticated(): Promise<boolean> {
    if (this.isAuthenticated()) {
      return true;
    }

    const authResult = await this.authenticate();
    return authResult.success;
  }

  /**
   * Make an authenticated request to a typed ProjectX endpoint
   *
   * @param endpoint - Typed endpoint with required parameters
   * @returns Promise<ApiResponse<T>> - API response
   */
  async callEndpoint<T>(endpoint: ProjectXEndpoint): Promise<ApiResponse<T>> {
    const isAuthenticated = await this.ensureAuthenticated();

    if (!isAuthenticated) {
      return {
        success: false,
        error: "Failed to authenticate with ProjectX API",
      } as ApiResponse<T>;
    }

    const url = ENDPOINT_URLS[endpoint.type];
    const send = () =>
      this.request<T>(url, {
        method: "POST",
        body: JSON.stringify(endpoint.params),
      });

    const response = await send();

    // Session tokens expire after 24 hours; log in again and retry once
    if (response.status === 401) {
      this.sessionToken = null;
      const reauth = await this.authenticate();
      if (!reauth.success) {
        return {
          success: false,
          error: reauth.error || "Failed to re-authenticate with ProjectX API",
          errorCode: reauth.errorCode,
          status: 401,
        } as ApiResponse<T>;
      }
      return send();
    }

    return response;
  }

  /**
   * Make an authenticated request, automatically handling authentication if needed
   *
   * @param endpoint - API endpoint to call (e.g., "/api/Account/search", "/health")
   * @param options - Fetch options (method, headers, body, etc.)
   * @returns Promise<ApiResponse<T>> - API response
   */
  async authenticatedRequest<T>(
    endpoint: string,
    options: RequestInit = {}
  ): Promise<ApiResponse<T>> {
    const isAuthenticated = await this.ensureAuthenticated();

    if (!isAuthenticated) {
      return {
        success: false,
        error: "Failed to authenticate with ProjectX API",
      };
    }

    return this.request<T>(endpoint, options);
  }

  /**
   * Search for accounts
   *
   * @see https://gateway.docs.projectx.com/docs/api-reference/account/search-accounts
   *
   * @param onlyActiveAccounts - Whether to filter only active accounts (true = active only, false = all accounts)
   * @returns Promise<ApiResponse<SearchAccountsResponse>> - Account search results
   */
  async searchAccounts(
    onlyActiveAccounts: boolean
  ): Promise<ApiResponse<SearchAccountsResponse>> {
    return this.callEndpoint<SearchAccountsResponse>({
      type: "searchAccounts",
      params: { onlyActiveAccounts },
    });
  }

  /**
   * Retrieve bars (historical market data)
   *
   * @see https://gateway.docs.projectx.com/docs/api-reference/market-data/retrieve-bars
   *
   * @param params - Parameters for retrieving bars
   *   - contractId: The contract ID to retrieve bars for
   *   - live: Whether to use live data (true) or simulated data (false)
   *   - startTime: Start time in ISO format (e.g., "2024-12-01T00:00:00Z")
   *   - endTime: End time in ISO format (e.g., "2024-12-31T21:00:00Z")
   *   - unit: Time unit (1=Second, 2=Minute, 3=Hour, 4=Day, 5=Week, 6=Month)
   *   - unitNumber: Number of units per bar
   *   - limit: Maximum number of bars to return
   *   - includePartialBar: Whether to include the current partial bar
   * @returns Promise<ApiResponse<RetrieveBarsResponse>> - Historical bars data
   */
  async retrieveBars(
    params: RetrieveBarsRequest
  ): Promise<ApiResponse<RetrieveBarsResponse>> {
    return this.callEndpoint<RetrieveBarsResponse>({
      type: "retrieveBars",
      params,
    });
  }

  /**
   * Search for contracts by text
   *
   * @see https://gateway.docs.projectx.com/docs/api-reference/market-data/search-contracts
   *
   * @param searchText - The name or symbol of the contract to search for (e.g., "NQ", "ES", "RTY")
   * @param live - Whether to search for contracts using live data (true) or simulated data (false)
   * @returns Promise<ApiResponse<SearchContractsResponse>> - Contract search results
   */
  async searchContracts(
    searchText: string,
    live: boolean
  ): Promise<ApiResponse<SearchContractsResponse>> {
    return this.callEndpoint<SearchContractsResponse>({
      type: "searchContracts",
      params: { searchText, live },
    });
  }

  /**
   * Search for contract by ID
   *
   * @see https://gateway.docs.projectx.com/docs/api-reference/market-data/search-contracts-by-id
   *
   * @param contractId - The specific contract ID to search for (e.g., "CON.F.US.ENQ.H25")
   * @returns Promise<ApiResponse<SearchContractByIdResponse>> - Contract details
   */
  async searchContractById(
    contractId: string
  ): Promise<ApiResponse<SearchContractByIdResponse>> {
    return this.callEndpoint<SearchContractByIdResponse>({
      type: "searchContractById",
      params: { contractId },
    });
  }

  /**
   * Search for orders within a time range
   *
   * @see https://gateway.docs.projectx.com/docs/api-reference/order/order-search
   *
   * @param startTimestamp - The start of the timestamp filter in ISO format (e.g., "2024-12-30T16:48:16.003Z")
   * @param endTimestamp - The end of the timestamp filter in ISO format (optional, defaults to current time)
   * @param accountId - The account ID (optional, uses configured accountId if not provided)
   * @returns Promise<ApiResponse<SearchOrdersResponse>> - Order search results
   */
  async searchOrders(
    startTimestamp: string,
    endTimestamp?: string,
    accountId?: number
  ): Promise<ApiResponse<SearchOrdersResponse>> {
    const targetAccountId = accountId ?? this.config.accountId;
    if (!targetAccountId) {
      return {
        success: false,
        error:
          "Account ID is required. Please provide it as a parameter or configure it in the client.",
      };
    }

    return this.callEndpoint<SearchOrdersResponse>({
      type: "searchOrders",
      params: { accountId: targetAccountId, startTimestamp, endTimestamp },
    });
  }

  /**
   * Search for open orders
   *
   * @see https://gateway.docs.projectx.com/docs/api-reference/order/order-search-open
   *
   * @param accountId - The account ID (optional, uses configured accountId if not provided)
   * @returns Promise<ApiResponse<SearchOpenOrdersResponse>> - Open orders
   */
  async searchOpenOrders(
    forAccountId?: number
  ): Promise<ApiResponse<SearchOpenOrdersResponse>> {
    const accountId = forAccountId ?? this.config.accountId;
    if (!accountId) {
      return {
        success: false,
        error:
          "Account ID is required. Please provide it as a parameter or configure it in the client.",
      };
    }

    return this.callEndpoint<SearchOpenOrdersResponse>({
      type: "searchOpenOrders",
      params: { accountId },
    });
  }

  /**
   * Place an order
   *
   * @see https://gateway.docs.projectx.com/docs/api-reference/order/order-place
   *
   * @param params - Order placement parameters (accountId is optional if configured in client)
   *   - contractId: The contract ID to trade (e.g., "CON.F.US.DA6.M25")
   *   - type: Order type from ORDER_TYPES (1=LIMIT, 2=MARKET, 4=STOP, 5=TRAILING_STOP, 6=JOIN_BID, 7=JOIN_ASK)
   *   - side: Order side from ORDER_SIDES (0=BID/buy, 1=ASK/sell)
   *   - size: Number of contracts to trade
   *   - limitPrice: Limit price for limit orders (optional)
   *   - stopPrice: Stop price for stop orders (optional)
   *   - trailPrice: Trail price for trailing stop orders (optional)
   *   - customTag: Custom tag for the order (optional)
   *   - linkedOrderId: ID of linked order (optional)
   *   - accountId: Account ID (optional, uses configured accountId if not provided)
   * @returns Promise<ApiResponse<PlaceOrderResponse>> - Order placement result
   */
  async placeOrder(
    params: Omit<PlaceOrderRequest, "accountId"> & { accountId?: number }
  ): Promise<ApiResponse<PlaceOrderResponse>> {
    const targetAccountId = params.accountId ?? this.config.accountId;
    if (!targetAccountId) {
      return {
        success: false,
        error:
          "Account ID is required. Please provide it in params or configure it in the client.",
      };
    }

    return this.callEndpoint<PlaceOrderResponse>({
      type: "placeOrder",
      params: { ...params, accountId: targetAccountId },
    });
  }

  /**
   * Cancel an order
   *
   * @see https://gateway.docs.projectx.com/docs/api-reference/order/order-cancel
   *
   * @param orderId - The order ID to cancel (returned from placeOrder)
   * @param accountId - The account ID (optional, uses configured accountId if not provided)
   * @returns Promise<ApiResponse<CancelOrderResponse>> - Cancellation result
   */
  async cancelOrder(
    orderId: number,
    accountId?: number
  ): Promise<ApiResponse<CancelOrderResponse>> {
    const targetAccountId = accountId ?? this.config.accountId;
    if (!targetAccountId) {
      return {
        success: false,
        error:
          "Account ID is required. Please provide it as a parameter or configure it in the client.",
      };
    }

    return this.callEndpoint<CancelOrderResponse>({
      type: "cancelOrder",
      params: { accountId: targetAccountId, orderId },
    });
  }

  /**
   * Modify an open order
   *
   * @see https://gateway.docs.projectx.com/docs/api-reference/order/order-modify
   *
   * @param params - Order modification parameters (accountId is optional if configured in client)
   *   - orderId: The order ID to modify (returned from placeOrder)
   *   - size: New size for the order (optional)
   *   - limitPrice: New limit price for limit orders (optional)
   *   - stopPrice: New stop price for stop orders (optional)
   *   - trailPrice: New trail price for trailing stop orders (optional)
   *   - accountId: Account ID (optional, uses configured accountId if not provided)
   * @returns Promise<ApiResponse<ModifyOrderResponse>> - Modification result
   */
  async modifyOrder(
    params: Omit<ModifyOrderRequest, "accountId"> & { accountId?: number }
  ): Promise<ApiResponse<ModifyOrderResponse>> {
    const targetAccountId = params.accountId ?? this.config.accountId;
    if (!targetAccountId) {
      return {
        success: false,
        error:
          "Account ID is required. Please provide it in params or configure it in the client.",
      };
    }

    return this.callEndpoint<ModifyOrderResponse>({
      type: "modifyOrder",
      params: { ...params, accountId: targetAccountId },
    });
  }

  /**
   * Close a position completely
   *
   * @see https://gateway.docs.projectx.com/docs/api-reference/positions/close-positions
   *
   * @param contractId - The contract ID to close the position for (e.g., "CON.F.US.DA6.M25")
   * @param accountId - The account ID (optional, uses configured accountId if not provided)
   * @returns Promise<ApiResponse<ClosePositionResponse>> - Close position result
   */
  async closePosition(
    contractId: string,
    accountId?: number
  ): Promise<ApiResponse<ClosePositionResponse>> {
    const targetAccountId = accountId ?? this.config.accountId;
    if (!targetAccountId) {
      return {
        success: false,
        error:
          "Account ID is required. Please provide it as a parameter or configure it in the client.",
      };
    }

    return this.callEndpoint<ClosePositionResponse>({
      type: "closePosition",
      params: { accountId: targetAccountId, contractId },
    });
  }

  /**
   * Partially close a position
   *
   * @see https://gateway.docs.projectx.com/docs/api-reference/positions/close-positions-partial
   *
   * @param contractId - The contract ID to partially close the position for (e.g., "CON.F.US.DA6.M25")
   * @param size - The number of contracts to close (must be less than current position size)
   * @param accountId - The account ID (optional, uses configured accountId if not provided)
   * @returns Promise<ApiResponse<PartialClosePositionResponse>> - Partial close result
   */
  async partialClosePosition(
    contractId: string,
    size: number,
    accountId?: number
  ): Promise<ApiResponse<PartialClosePositionResponse>> {
    const targetAccountId = accountId ?? this.config.accountId;
    if (!targetAccountId) {
      return {
        success: false,
        error:
          "Account ID is required. Please provide it as a parameter or configure it in the client.",
      };
    }

    return this.callEndpoint<PartialClosePositionResponse>({
      type: "partialClosePosition",
      params: { accountId: targetAccountId, contractId, size },
    });
  }

  /**
   * Search for open positions
   *
   * @see https://gateway.docs.projectx.com/docs/api-reference/positions/search-open-positions
   *
   * @param accountId - The account ID (optional, uses configured accountId if not provided)
   * @returns Promise<ApiResponse<SearchPositionsResponse>> - Open positions
   */
  async searchPositions(
    accountId?: number
  ): Promise<ApiResponse<SearchPositionsResponse>> {
    const targetAccountId = accountId ?? this.config.accountId;
    if (!targetAccountId) {
      return {
        success: false,
        error:
          "Account ID is required. Please provide it as a parameter or configure it in the client.",
      };
    }

    return this.callEndpoint<SearchPositionsResponse>({
      type: "searchPositions",
      params: { accountId: targetAccountId },
    });
  }

  /**
   * Search for trades within a time range
   *
   * @see https://gateway.docs.projectx.com/docs/api-reference/trade/trade-search
   *
   * @param startTimestamp - The start of the timestamp filter in ISO format (e.g., "2025-01-20T15:47:39.882Z")
   * @param endTimestamp - The end of the timestamp filter in ISO format (optional, defaults to current time)
   * @param accountId - The account ID (optional, uses configured accountId if not provided)
   * @returns Promise<ApiResponse<SearchTradesResponse>> - Trade search results
   */
  async searchTrades(
    startTimestamp: string,
    endTimestamp?: string,
    accountId?: number
  ): Promise<ApiResponse<SearchTradesResponse>> {
    const targetAccountId = accountId ?? this.config.accountId;
    if (!targetAccountId) {
      return {
        success: false,
        error:
          "Account ID is required. Please provide it as a parameter or configure it in the client.",
      };
    }

    return this.callEndpoint<SearchTradesResponse>({
      type: "searchTrades",
      params: { accountId: targetAccountId, startTimestamp, endTimestamp },
    });
  }

  /**
   * Health check endpoint to verify API connectivity
   *
   * @returns Promise<ApiResponse<any>> - Health check response
   */
  async healthCheck(): Promise<ApiResponse<any>> {
    return this.request<any>("/health");
  }

  // ============================================================================
  // REAL-TIME DATA STREAMING METHODS
  // ============================================================================

  /**
   * Set up event handlers for real-time data
   *
   * @param handlers - Event handlers for real-time data
   */
  setRealTimeEventHandlers(handlers: RealTimeEventHandlers): void {
    this.eventHandlers = { ...this.eventHandlers, ...handlers };
  }

  /**
   * Connect to the user hub for real-time user data (accounts, orders, positions, trades)
   *
   * @see https://gateway.docs.projectx.com/docs/realtime/
   *
   * @param options - Subscription options for user data
   * @returns Promise<boolean> - True if connection successful
   */
  async connectUserHub(
    options: UserHubSubscriptionOptions = {}
  ): Promise<boolean> {
    if (!this.sessionToken) {
      console.error("Must be authenticated before connecting to user hub");
      return false;
    }

    const targetAccountId = this.config.accountId;
    if (
      !targetAccountId &&
      (options.subscribeOrders ||
        options.subscribePositions ||
        options.subscribeTrades)
    ) {
      console.error(
        `Account ID is required for order, position, or trade subscriptions. 
        Current config: ${JSON.stringify({
          accountId: this.config.accountId,
          hasAccountId: !!this.config.accountId,
          envAccountId: Bun.env.TOPSTEP_ACCOUNT_ID,
        })}`
      );
      return false;
    }

    try {
      const userHubUrl = `${this.realtimeUrl}/hubs/user?access_token=${this.sessionToken}`;

      this.userHubConnection = new HubConnectionBuilder()
        .withUrl(userHubUrl, {
          skipNegotiation: true,
          transport: HttpTransportType.WebSockets,
          accessTokenFactory: () => this.sessionToken!,
          timeout: this.config.timeout || 10000,
        })
        .withAutomaticReconnect()
        .configureLogging(LogLevel.Error)
        .build();

      // Set up event handlers
      this.setupUserHubEventHandlers();

      // Start connection
      await this.userHubConnection.start();
      this.isUserHubConnected = true;

      // Subscribe to data streams
      await this.subscribeToUserHubData(options);

      if (this.eventHandlers.onConnected) {
        this.eventHandlers.onConnected();
      }

      console.log("✅ Connected to ProjectX User Hub");
      return true;
    } catch (error) {
      console.error("❌ Failed to connect to User Hub:", error);
      if (this.eventHandlers.onError) {
        this.eventHandlers.onError(error as Error);
      }
      return false;
    }
  }

  /**
   * Connect to the market hub for real-time market data (quotes, trades, depth)
   *
   * @see https://gateway.docs.projectx.com/docs/realtime/
   *
   * @param options - Subscription options for market data
   * @returns Promise<boolean> - True if connection successful
   */
  async connectMarketHub(
    options: MarketHubSubscriptionOptions
  ): Promise<boolean> {
    if (!this.sessionToken) {
      console.error("Must be authenticated before connecting to market hub");
      return false;
    }

    if (!options.contractIds || options.contractIds.length === 0) {
      console.error(
        "At least one contract ID is required for market hub connection"
      );
      return false;
    }

    try {
      const marketHubUrl = `${this.realtimeUrl}/hubs/market?access_token=${this.sessionToken}`;

      this.marketHubConnection = new HubConnectionBuilder()
        .withUrl(marketHubUrl, {
          skipNegotiation: true,
          transport: HttpTransportType.WebSockets,
          accessTokenFactory: () => this.sessionToken!,
          timeout: this.config.timeout || 10000,
        })
        .withAutomaticReconnect()
        .configureLogging(LogLevel.Error)
        .build();

      // Set up event handlers
      this.setupMarketHubEventHandlers();

      // Start connection
      await this.marketHubConnection.start();
      this.isMarketHubConnected = true;

      // Subscribe to data streams
      await this.subscribeToMarketHubData(options);

      if (this.eventHandlers.onConnected) {
        this.eventHandlers.onConnected();
      }

      console.log("✅ Connected to ProjectX Market Hub");
      return true;
    } catch (error) {
      console.error("❌ Failed to connect to Market Hub:", error);
      if (this.eventHandlers.onError) {
        this.eventHandlers.onError(error as Error);
      }
      return false;
    }
  }

  /**
   * Disconnect from the user hub
   */
  async disconnectUserHub(): Promise<void> {
    if (this.userHubConnection) {
      try {
        await this.userHubConnection.stop();
        this.isUserHubConnected = false;
        console.log("✅ Disconnected from ProjectX User Hub");
      } catch (error) {
        console.error("❌ Error disconnecting from User Hub:", error);
      }
    }
  }

  /**
   * Disconnect from the market hub
   */
  async disconnectMarketHub(): Promise<void> {
    if (this.marketHubConnection) {
      try {
        await this.marketHubConnection.stop();
        this.isMarketHubConnected = false;
        console.log("✅ Disconnected from ProjectX Market Hub");
      } catch (error) {
        console.error("❌ Error disconnecting from Market Hub:", error);
      }
    }
  }

  /**
   * Disconnect from all real-time hubs
   */
  async disconnectAllHubs(): Promise<void> {
    await Promise.all([this.disconnectUserHub(), this.disconnectMarketHub()]);
  }

  /**
   * Check if user hub is connected
   */
  getUserHubConnectionStatus(): boolean {
    return this.isUserHubConnected;
  }

  /**
   * Check if market hub is connected
   */
  getMarketHubConnectionStatus(): boolean {
    return this.isMarketHubConnected;
  }

  /**
   * Subscribe to additional contracts in market hub
   *
   * @param contractIds - Contract IDs to subscribe to
   * @param options - Subscription options
   */
  async subscribeToContracts(
    contractIds: string[],
    options: Partial<MarketHubSubscriptionOptions> = {}
  ): Promise<void> {
    if (!this.marketHubConnection || !this.isMarketHubConnected) {
      throw new Error("Market hub not connected");
    }

    for (const contractId of contractIds) {
      if (options.subscribeQuotes) {
        await this.marketHubConnection.invoke(
          "SubscribeContractQuotes",
          contractId
        );
      }
      if (options.subscribeTrades) {
        await this.marketHubConnection.invoke(
          "SubscribeContractTrades",
          contractId
        );
      }
      if (options.subscribeDepth) {
        await this.marketHubConnection.invoke(
          "SubscribeContractMarketDepth",
          contractId
        );
      }
    }
  }

  /**
   * Unsubscribe from contracts in market hub
   *
   * @param contractIds - Contract IDs to unsubscribe from
   * @param options - Unsubscription options
   */
  async unsubscribeFromContracts(
    contractIds: string[],
    options: Partial<MarketHubSubscriptionOptions> = {}
  ): Promise<void> {
    if (!this.marketHubConnection || !this.isMarketHubConnected) {
      throw new Error("Market hub not connected");
    }

    for (const contractId of contractIds) {
      if (options.subscribeQuotes) {
        await this.marketHubConnection.invoke(
          "UnsubscribeContractQuotes",
          contractId
        );
      }
      if (options.subscribeTrades) {
        await this.marketHubConnection.invoke(
          "UnsubscribeContractTrades",
          contractId
        );
      }
      if (options.subscribeDepth) {
        await this.marketHubConnection.invoke(
          "UnsubscribeContractMarketDepth",
          contractId
        );
      }
    }
  }

  // Private helper methods for real-time functionality
  private setupUserHubEventHandlers(): void {
    if (!this.userHubConnection) return;

    this.userHubConnection.on(
      "GatewayUserAccount",
      (data: RealTimeUserAccount) => {
        if (this.eventHandlers.onUserAccount) {
          this.eventHandlers.onUserAccount(data);
        }
      }
    );

    this.userHubConnection.on("GatewayUserOrder", (data: RealTimeUserOrder) => {
      if (this.eventHandlers.onUserOrder) {
        this.eventHandlers.onUserOrder(data);
      }
    });

    this.userHubConnection.on(
      "GatewayUserPosition",
      (data: RealTimeUserPosition) => {
        if (this.eventHandlers.onUserPosition) {
          this.eventHandlers.onUserPosition(data);
        }
      }
    );

    this.userHubConnection.on("GatewayUserTrade", (data: RealTimeUserTrade) => {
      if (this.eventHandlers.onUserTrade) {
        this.eventHandlers.onUserTrade(data);
      }
    });

    this.userHubConnection.onreconnected((connectionId?: string) => {
      console.log("🔄 User Hub Reconnected");
      if (this.eventHandlers.onReconnected) {
        this.eventHandlers.onReconnected(connectionId || "");
      }
    });

    this.userHubConnection.onclose(() => {
      this.isUserHubConnected = false;
      console.log("🔌 User Hub Disconnected");
      if (this.eventHandlers.onDisconnected) {
        this.eventHandlers.onDisconnected();
      }
    });
  }

  private setupMarketHubEventHandlers(): void {
    if (!this.marketHubConnection) return;

    this.marketHubConnection.on(
      "GatewayQuote",
      (contractId: string, data: RealTimeQuote) => {
        // Store the latest quote
        const existing = this.latestQuotes.get(contractId);
        if (existing) {
          // Merge with existing data
          this.latestQuotes.set(contractId, {
            ...existing,
            ...data,
            symbol: data.symbol || existing.symbol,
            lastUpdated: data.lastUpdated,
            timestamp: data.timestamp,
          });
        } else {
          this.latestQuotes.set(contractId, data);
        }

        if (this.eventHandlers.onQuote) {
          this.eventHandlers.onQuote(
            contractId,
            this.latestQuotes.get(contractId)!
          );
        }
      }
    );

    this.marketHubConnection.on(
      "GatewayTrade",
      (contractId: string, data: RealTimeTrade) => {
        if (this.eventHandlers.onTrade) {
          this.eventHandlers.onTrade(contractId, data);
        }
      }
    );

    this.marketHubConnection.on(
      "GatewayDepth",
      (contractId: string, data: RealTimeDepth) => {
        if (this.eventHandlers.onDepth) {
          this.eventHandlers.onDepth(contractId, data);
        }
      }
    );

    this.marketHubConnection.onreconnected((connectionId?: string) => {
      console.log("🔄 Market Hub Reconnected");
      if (this.eventHandlers.onReconnected) {
        this.eventHandlers.onReconnected(connectionId || "");
      }
    });

    this.marketHubConnection.onclose(() => {
      this.isMarketHubConnected = false;
      console.log("🔌 Market Hub Disconnected");
      if (this.eventHandlers.onDisconnected) {
        this.eventHandlers.onDisconnected();
      }
    });
  }

  private async subscribeToUserHubData(
    options: UserHubSubscriptionOptions
  ): Promise<void> {
    if (!this.userHubConnection) return;

    const targetAccountId = this.config.accountId;

    if (options.subscribeAccounts !== false) {
      await this.userHubConnection.invoke("SubscribeAccounts");
    }

    if (options.subscribeOrders && targetAccountId) {
      await this.userHubConnection.invoke("SubscribeOrders", targetAccountId);
    }

    if (options.subscribePositions && targetAccountId) {
      await this.userHubConnection.invoke(
        "SubscribePositions",
        targetAccountId
      );
    }

    if (options.subscribeTrades && targetAccountId) {
      await this.userHubConnection.invoke("SubscribeTrades", targetAccountId);
    }
  }

  private async subscribeToMarketHubData(
    options: MarketHubSubscriptionOptions
  ): Promise<void> {
    if (!this.marketHubConnection) return;

    for (const contractId of options.contractIds) {
      if (options.subscribeQuotes !== false) {
        await this.marketHubConnection.invoke(
          "SubscribeContractQuotes",
          contractId
        );
      }
      if (options.subscribeTrades !== false) {
        await this.marketHubConnection.invoke(
          "SubscribeContractTrades",
          contractId
        );
      }
      if (options.subscribeDepth !== false) {
        await this.marketHubConnection.invoke(
          "SubscribeContractMarketDepth",
          contractId
        );
      }
    }
  }

  /**
   * Get the current price for a symbol (lastPrice, or mid-point of bid/ask if lastPrice not available)
   */
  getCurrentPrice(contractId: string): number | null {
    const quote = this.latestQuotes.get(contractId);
    if (!quote) return null;

    // Prefer lastPrice if available
    if (quote.lastPrice !== undefined) {
      return quote.lastPrice;
    }

    // Otherwise calculate mid-point of bid/ask
    if (quote.bestBid !== undefined && quote.bestAsk !== undefined) {
      return (quote.bestBid + quote.bestAsk) / 2;
    }

    // Return bid or ask if only one is available
    if (quote.bestBid !== undefined) return quote.bestBid;
    if (quote.bestAsk !== undefined) return quote.bestAsk;

    return null;
  }
}
