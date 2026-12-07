/**
 * Builds the model arena from configuration. Shared by the engine and the
 * command line, so both read the same measurements the same way.
 */

import type { Clock } from "../core/clock";
import type { AppConfig } from "../core/config";
import { ModelArena } from "../learning/arena";
import type { AccountRules } from "../topstep/rules";
import type { Db } from "../storage/db";

export function createArena(
  config: AppConfig,
  db: Db,
  clock: Clock,
  rules: AccountRules
): ModelArena {
  const a = config.arena;
  return new ModelArena(
    db,
    clock,
    // With comparison switched off, each job has one contender: the
    // configured model.
    {
      entry: a.enabled ? a.entryModels : [config.ai.analystModel],
      review: a.enabled ? a.reviewModels : [config.ai.fastModel],
    },
    {
      minSamples: a.minSamples,
      equalSamples: a.equalSamples,
      evidence: a.evidence,
      marginR: a.marginR,
      // What 1R is worth in dollars, so a model's cost can be set against
      // the value of its decisions.
      riskUsd: Math.max(
        Math.min(config.risk.riskPerTradePct * rules.maxLossLimit, config.risk.maxRiskPerTradeUsd),
        1
      ),
    }
  );
}

export function ideationModels(config: AppConfig): string[] {
  return config.arena.enabled ? config.arena.ideationModels : [config.ai.researchModel];
}
