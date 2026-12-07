/**
 * The user's Topstep accounts.
 *
 * The engine trades one account, the one selected. Everything here about any
 * other account is read only: which accounts exist, and what they hold, so
 * that the engine never ends up opposite a position in another of them.
 */

import type {
  ApiResponse,
  SearchAccountsResponse,
  SearchContractByIdResponse,
  SearchPositionsResponse,
} from "../clients/projectx/index";
import type { AccountType } from "../core/config";
import { rootOfContractName } from "../core/instruments";
import { err, ok, type Result } from "../core/types";
import { detectAccount, type HeldElsewhere } from "../topstep/rules";

export interface AccountOption {
  id: string;
  name: string;
  balance: number;
  canTrade: boolean;
  /** Read from the account's name; absent when the name does not say */
  type?: AccountType;
  size?: number;
  /** Live Funded accounts cannot be traded through the API */
  liveFunded: boolean;
  /** Whether the name says a Daily Loss Limit was bought with the account */
  dailyLossLimit?: boolean;
}

export interface AccountDirectory {
  /** Every active account on the login */
  list(): Promise<Result<AccountOption[]>>;
  /**
   * Open positions in every account other than `selectedId`. Practice
   * accounts are left out: Topstep does not count them as hedging.
   */
  positionsElsewhere(selectedId: string): Promise<Result<HeldElsewhere[]>>;
}

/** The part of the ProjectX client the directory reads with. It has no way to write. */
export interface DirectoryClient {
  searchAccounts(onlyActive: boolean): Promise<ApiResponse<SearchAccountsResponse>>;
  searchPositions(accountId: number): Promise<ApiResponse<SearchPositionsResponse>>;
  searchContractById(contractId: string): Promise<ApiResponse<SearchContractByIdResponse>>;
}

const POSITION_LONG = 1;

export function describeAccount(a: {
  id: number | string;
  name: string;
  balance: number;
  canTrade: boolean;
}): AccountOption {
  const d = detectAccount(a.name);
  return {
    id: String(a.id),
    name: a.name,
    balance: a.balance,
    canTrade: a.canTrade,
    type: d.type,
    size: d.size,
    liveFunded: d.liveFunded,
    dailyLossLimit: d.dailyLossLimit,
  };
}

export class TopstepDirectory implements AccountDirectory {
  /** Contract id to product root, such as "MNQ". Contracts do not change product. */
  private roots = new Map<string, string>();

  constructor(
    private client: DirectoryClient,
    known: Map<string, string> = new Map()
  ) {
    for (const [contractId, symbol] of known) this.roots.set(contractId, symbol);
  }

  /** Teach the directory contracts that have already been looked up. */
  learn(contractToSymbol: Map<string, string>): void {
    for (const [contractId, symbol] of contractToSymbol) this.roots.set(contractId, symbol);
  }

  async list(): Promise<Result<AccountOption[]>> {
    const res = await this.client.searchAccounts(true);
    if (!res.success || !res.data) return err(`Account search: ${res.error ?? "no response"}`);
    if (!res.data.success) {
      return err(`Account search: ${res.data.errorMessage ?? `rejected (code ${res.data.errorCode})`}`);
    }
    return ok(res.data.accounts.map(describeAccount));
  }

  private async rootOf(contractId: string): Promise<string | null> {
    const known = this.roots.get(contractId);
    if (known) return known;
    const res = await this.client.searchContractById(contractId);
    // The gateway documents a single `contract`; the client types a list.
    const data = res.data as
      | { success?: boolean; contract?: { name?: string }; contracts?: { name?: string }[] }
      | undefined;
    const name =
      res.success && data?.success ? (data.contract?.name ?? data.contracts?.[0]?.name) : undefined;
    const root = name ? rootOfContractName(name) : null;
    if (root) this.roots.set(contractId, root);
    return root;
  }

  async positionsElsewhere(selectedId: string): Promise<Result<HeldElsewhere[]>> {
    const accounts = await this.list();
    if (!accounts.ok) return accounts;

    const held: HeldElsewhere[] = [];
    for (const a of accounts.value) {
      if (a.id === selectedId || a.type === "practice") continue;
      const res = await this.client.searchPositions(Number(a.id));
      if (!res.success || !res.data || !res.data.success) {
        return err(
          `Could not read the positions of ${a.name}: ${res.error ?? res.data?.errorMessage ?? "no response"}`
        );
      }
      for (const p of res.data.positions) {
        if (p.size <= 0) continue;
        const root = await this.rootOf(p.contractId);
        // A product that cannot be named cannot be shown to be unrelated.
        if (!root) return err(`Could not identify ${p.contractId}, held in ${a.name}`);
        held.push({
          accountName: a.name,
          root,
          side: p.type === POSITION_LONG ? "long" : "short",
          size: p.size,
        });
      }
    }
    return ok(held);
  }
}

/** A fixed set of accounts, for simulated runs and tests. */
export class FixedDirectory implements AccountDirectory {
  constructor(
    private accounts: AccountOption[],
    private held: (selectedId: string) => HeldElsewhere[] = () => []
  ) {}

  async list(): Promise<Result<AccountOption[]>> {
    return ok(this.accounts.map((a) => ({ ...a })));
  }

  async positionsElsewhere(selectedId: string): Promise<Result<HeldElsewhere[]>> {
    return ok(this.held(selectedId));
  }
}
