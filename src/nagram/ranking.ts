/** Which foods contributed most of one nutrient over a range of days. Pure arithmetic over already-read days. */

import { type DayOutcome, NUTRIENT_KEYS, type NutrientKey } from './types.js';
import { round } from './util.js';

export const RANKABLE_NUTRIENTS = NUTRIENT_KEYS;

export interface RankedItem {
  name: string;
  kind: 'food' | 'recipe';
  total: number;
  /** How many diary lines contributed. */
  lines: number;
  /** Lines of this item where the nutrient is unknown; the total then counts only the known ones, so it is a minimum. */
  unknown_lines: number;
}

export interface Ranking {
  nutrient: NutrientKey;
  unit: 'kcal' | 'g';
  ranking: RankedItem[];
  /** Sum over every ranked item, not only the top ones. */
  grand_total: number;
  days: { filled: number; empty: number; failed: number };
  failed_days: Array<{ date: string; error: string }>;
}

export function rankNutrient(outcomes: DayOutcome[], nutrient: NutrientKey, limit: number): Ranking {
  const items = new Map<string, RankedItem>();
  const days = { filled: 0, empty: 0, failed: 0 };
  const failed_days: Array<{ date: string; error: string }> = [];
  for (const o of outcomes) {
    if (o.status === 'empty') {
      days.empty += 1;
      continue;
    }
    if (o.status === 'error') {
      days.failed += 1;
      failed_days.push({ date: o.date, error: o.error });
      continue;
    }
    days.filled += 1;
    for (const meal of o.day.meals) {
      for (const entry of meal.entries) {
        const key = `${entry.kind}:${entry.item_id}`;
        let item = items.get(key);
        if (!item) {
          item = { name: entry.name, kind: entry.kind, total: 0, lines: 0, unknown_lines: 0 };
          items.set(key, item);
        }
        item.lines += 1;
        const v = entry.nutrients[nutrient];
        if (v === null) item.unknown_lines += 1;
        else item.total += v;
      }
    }
  }
  // Sort and filter on the exact sums; round only what is reported (a small contribution must not vanish through rounding).
  const all = [...items.values()].sort((a, b) => b.total - a.total);
  return {
    nutrient,
    unit: nutrient === 'kcal' ? 'kcal' : 'g',
    ranking: all.filter(i => i.total > 0).slice(0, limit).map(i => ({ ...i, total: round(i.total, 2) ?? 0 })),
    grand_total: round(all.reduce((s, i) => s + i.total, 0), 1) ?? 0,
    days,
    failed_days,
  };
}
