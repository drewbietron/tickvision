/**
 * Contract resolution: finds the currently active futures contract for each
 * instrument, so the engine follows the front month through each roll.
 */

import type { ApiResponse, SearchContractsResponse } from "../clients/projectx";
import { contractNameMatches } from "../core/instruments";
import { err, ok, type InstrumentSpec, type Result } from "../core/types";

export interface ContractSearch {
  searchContracts(
    text: string,
    live: boolean
  ): Promise<ApiResponse<SearchContractsResponse>>;
}

/**
 * Set `contractId` on each instrument and adopt the tick size and value the
 * broker reports, which take precedence over the built-in table.
 */
export async function resolveContracts(
  client: ContractSearch,
  instruments: Map<string, InstrumentSpec>
): Promise<Result<Map<string, string>>> {
  const contractToSymbol = new Map<string, string>();
  const missing: string[] = [];

  for (const spec of instruments.values()) {
    const res = await client.searchContracts(spec.root, false);
    if (!res.success || !res.data) {
      return err(`Contract search ${spec.root}: ${res.error ?? "no response"}`);
    }
    if (!res.data.success) {
      return err(
        `Contract search ${spec.root}: ${res.data.errorMessage ?? `rejected (code ${res.data.errorCode})`}`
      );
    }

    const match = res.data.contracts.find(
      (c) => c.activeContract && contractNameMatches(spec.root, c.name)
    );
    if (!match) {
      missing.push(spec.root);
      continue;
    }
    spec.contractId = match.id;
    if (match.tickSize > 0) spec.tickSize = match.tickSize;
    if (match.tickValue > 0) spec.tickValue = match.tickValue;
    contractToSymbol.set(match.id, spec.root);
  }

  if (missing.length > 0) {
    return err(`No active contract found for: ${missing.join(", ")}`);
  }

  // The contract each market's prices come from: its full-size contract,
  // which a micro tracks one to one and which has the deeper history.
  // Orders still go to the instrument's own contract.
  const byMarket = new Map<string, string | null>();
  for (const spec of instruments.values()) {
    if (spec.root === spec.symbol) {
      spec.dataContractId = spec.contractId;
      continue;
    }
    let id = byMarket.get(spec.symbol);
    if (id === undefined) {
      id = null;
      const res = await client.searchContracts(spec.symbol, false);
      if (res.success && res.data?.success) {
        const match = res.data.contracts.find(
          (c) => c.activeContract && contractNameMatches(spec.symbol, c.name)
        );
        id = match?.id ?? null;
      }
      byMarket.set(spec.symbol, id);
    }
    // Without the full-size contract on the gateway (Bitcoin, Ether), the
    // traded contract's own prices serve.
    spec.dataContractId = id ?? spec.contractId;
  }
  return ok(contractToSymbol);
}
