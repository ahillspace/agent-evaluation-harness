import { parseDecimal, type Decimal } from "./numeric.js";

// Keep decimal coefficients until returning a number to the usage contract.
// Converting the coefficient and then dividing would round twice.
function amount(coefficient: bigint, scale: number): number {
  return Number(`${coefficient}e-${scale}`);
}

export function tokenCostUsd(tokens: number, usdPerMillion: number): number {
  const rate = parseDecimal(usdPerMillion)!;
  return amount(BigInt(tokens) * rate.coefficient, rate.scale + 6);
}

/** An unreported charge makes the strict total unknown, including after later reports. */
export class CostTotal {
  private total: Decimal | undefined = { coefficient: 0n, scale: 0 };

  static difference(current: number, previous: number): CostTotal {
    const result = new CostTotal();
    const end = parseDecimal(current),
      start = parseDecimal(previous);
    if (!end || !start || previous < 0 || current < previous) {
      result.total = undefined;
      return result;
    }
    const scale = Math.max(end.scale, start.scale);
    result.total = {
      scale,
      coefficient:
        end.coefficient * 10n ** BigInt(scale - end.scale) -
        start.coefficient * 10n ** BigInt(scale - start.scale),
    };
    return result;
  }

  add(costUsd: number | CostTotal | undefined): void {
    const charge =
      costUsd instanceof CostTotal
        ? costUsd.total
        : parseDecimal(costUsd ?? null);
    if (!this.total || !charge || charge.coefficient < 0n) {
      this.total = undefined;
      return;
    }
    const scale = Math.max(charge.scale, this.total.scale);
    this.total.coefficient =
      this.total.coefficient * 10n ** BigInt(scale - this.total.scale) +
      charge.coefficient * 10n ** BigInt(scale - charge.scale);
    this.total.scale = scale;
  }

  value(): number | undefined {
    if (!this.total) return undefined;
    const value = amount(this.total.coefficient, this.total.scale);
    return Number.isFinite(value) ? value : undefined;
  }

  reaches(limit: number): boolean | undefined {
    const ceiling = parseDecimal(limit);
    if (!this.total || !ceiling) return undefined;
    const scale = Math.max(this.total.scale, ceiling.scale);
    return (
      this.total.coefficient * 10n ** BigInt(scale - this.total.scale) >=
      ceiling.coefficient * 10n ** BigInt(scale - ceiling.scale)
    );
  }
}
