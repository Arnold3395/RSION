import type { CloudTierConfig } from "@rsion/uhal";
import { BudgetExceededError } from "./errors.js";
import type {
  BudgetSnapshotProvider,
  CloudUsageRecord,
  CostLedgerSink,
  SpendSnapshot
} from "./types.js";

const DAY_MS = 86_400_000;
const MONTH_MS = 30 * DAY_MS;

export function computeCallCostUsd(
  tierConfig: CloudTierConfig,
  inputTokens: number,
  cachedInputTokens: number,
  outputTokens: number
): number {
  const safeCached = Math.min(Math.max(0, cachedInputTokens), Math.max(0, inputTokens));
  const uncachedInput = Math.max(0, inputTokens - safeCached);
  // Cached input tokens typically cost <= 50% of standard input tokens across providers
  const inputCost =
    ((uncachedInput + safeCached * 0.5) * tierConfig.pricePer1MInputUsd) / 1_000_000;
  const outputCost = (Math.max(0, outputTokens) * tierConfig.pricePer1MOutputUsd) / 1_000_000;
  return Number((inputCost + outputCost).toFixed(8));
}

export function estimateMaxCallCostUsd(
  tierConfig: CloudTierConfig,
  estimatedInputTokens: number
): number {
  return computeCallCostUsd(tierConfig, estimatedInputTokens, 0, tierConfig.maxOutputTokens);
}

/** Default in-memory cost ledger used when no external SQLite ledger is wired. */
export class InMemoryCostLedger implements BudgetSnapshotProvider, CostLedgerSink {
  private readonly records: CloudUsageRecord[] = [];
  private readonly nowFn: () => number;

  constructor(nowFn: () => number = () => Date.now()) {
    this.nowFn = nowFn;
  }

  recordCost(record: CloudUsageRecord): void {
    this.records.push(record);
  }

  getRecords(): readonly CloudUsageRecord[] {
    return this.records;
  }

  getSpendSnapshot(): SpendSnapshot {
    const now = this.nowFn();
    const dayStart = now - DAY_MS;
    const monthStart = now - MONTH_MS;
    let todayUsd = 0;
    let monthUsd = 0;
    for (const r of this.records) {
      if (r.ts >= monthStart) {
        monthUsd += r.costUsd;
        if (r.ts >= dayStart) {
          todayUsd += r.costUsd;
        }
      }
    }
    return { todayUsd, monthUsd };
  }
}

export interface BudgetReservation {
  readonly reservedUsd: number;
  release(actualRecord?: CloudUsageRecord): Promise<void>;
}

export interface BudgetStatus {
  todayUsd: number;
  monthUsd: number;
  reservedDailyUsd: number;
  reservedMonthlyUsd: number;
  dailyCap: number;
  monthlyCap: number;
  circuitOpen: boolean;
}

/**
 * Race-free USD budget tracker.
 * Serializes cap checks + reservations via a promise mutex so concurrent calls
 * cannot both pass a cap check and overshoot daily/monthly USD limits.
 */
export class BudgetTracker {
  private reservedDailyUsd = 0;
  private reservedMonthlyUsd = 0;
  private mutexTail: Promise<void> = Promise.resolve();

  private readonly dailyUsdCap: number;
  private readonly monthlyUsdCap: number;
  private readonly snapshotProvider: BudgetSnapshotProvider;
  private readonly costLedgerSink: CostLedgerSink;

  constructor(params: {
    dailyUsdCap: number;
    monthlyUsdCap: number;
    snapshotProvider: BudgetSnapshotProvider;
    costLedgerSink: CostLedgerSink;
  }) {
    this.dailyUsdCap = params.dailyUsdCap;
    this.monthlyUsdCap = params.monthlyUsdCap;
    this.snapshotProvider = params.snapshotProvider;
    this.costLedgerSink = params.costLedgerSink;
  }

  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.mutexTail;
    let release!: () => void;
    this.mutexTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    return prev.then(async () => {
      try {
        return await fn();
      } finally {
        release();
      }
    });
  }

  async reserve(estimatedCallUsd: number): Promise<BudgetReservation> {
    const safeEst = Math.max(0, estimatedCallUsd);
    return this.runExclusive(async () => {
      const snap = await this.snapshotProvider.getSpendSnapshot();
      if (snap.todayUsd + this.reservedDailyUsd + safeEst > this.dailyUsdCap + 1e-12) {
        throw new BudgetExceededError({
          scope: "daily",
          currentUsd: snap.todayUsd,
          reservedUsd: this.reservedDailyUsd,
          estimatedCallUsd: safeEst,
          capUsd: this.dailyUsdCap
        });
      }
      if (snap.monthUsd + this.reservedMonthlyUsd + safeEst > this.monthlyUsdCap + 1e-12) {
        throw new BudgetExceededError({
          scope: "monthly",
          currentUsd: snap.monthUsd,
          reservedUsd: this.reservedMonthlyUsd,
          estimatedCallUsd: safeEst,
          capUsd: this.monthlyUsdCap
        });
      }
      this.reservedDailyUsd += safeEst;
      this.reservedMonthlyUsd += safeEst;

      let released = false;
      return {
        reservedUsd: safeEst,
        release: async (actualRecord?: CloudUsageRecord) => {
          if (released) return;
          released = true;
          await this.runExclusive(async () => {
            try {
              if (actualRecord) {
                await this.costLedgerSink.recordCost(actualRecord);
              }
            } finally {
              this.reservedDailyUsd = Math.max(0, this.reservedDailyUsd - safeEst);
              this.reservedMonthlyUsd = Math.max(0, this.reservedMonthlyUsd - safeEst);
            }
          });
        }
      };
    });
  }

  async getStatus(): Promise<BudgetStatus> {
    return this.runExclusive(async () => {
      const snap = await this.snapshotProvider.getSpendSnapshot();
      const circuitOpen =
        snap.todayUsd + this.reservedDailyUsd >= this.dailyUsdCap ||
        snap.monthUsd + this.reservedMonthlyUsd >= this.monthlyUsdCap;
      return {
        todayUsd: snap.todayUsd,
        monthUsd: snap.monthUsd,
        reservedDailyUsd: this.reservedDailyUsd,
        reservedMonthlyUsd: this.reservedMonthlyUsd,
        dailyCap: this.dailyUsdCap,
        monthlyCap: this.monthlyUsdCap,
        circuitOpen
      };
    });
  }
}
