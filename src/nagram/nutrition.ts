/** Pure nutrition arithmetic. Unknown (null) is never treated as zero. */

import { type Goals, NUTRIENT_KEYS, type NutrientKey, type Nutrients } from './types.js';
import { round } from './util.js';

export const emptyNutrients = (): Nutrients => ({
  kcal: null,
  protein: null,
  carbohydrates: null,
  fat: null,
  fiber: null,
  sugars: null,
  saturated_fat: null,
  salt: null,
});

/** Nutrition scaled by `factor`, rounded to `digits` decimals (unknown stays unknown). */
export function scaleNutrients(n: Nutrients, factor: number, digits = 1): Nutrients {
  const out = emptyNutrients();
  for (const key of NUTRIENT_KEYS) out[key] = n[key] === null ? null : round(n[key] * factor, digits);
  return out;
}

export interface NutrientSum {
  totals: Nutrients;
  /**
   * Nutrients where at least one line has no value. The total then counts only
   * the lines that do, so it is a minimum, not an exact figure.
   */
  incomplete: NutrientKey[];
}

/**
 * Adds up lines. A nutrient is null in the total only when no line knew it;
 * when some did and some did not, the sum of the known ones is reported and the
 * nutrient is listed in `incomplete`.
 */
export function sumNutrients(lines: ReadonlyArray<Nutrients>): NutrientSum {
  const totals = emptyNutrients();
  const incomplete: NutrientKey[] = [];
  for (const key of NUTRIENT_KEYS) {
    let sum = 0;
    let known = 0;
    for (const line of lines) {
      const v = line[key];
      if (v !== null) {
        sum += v;
        known += 1;
      }
    }
    totals[key] = known === 0 ? null : round(sum, 1);
    if (known > 0 && known < lines.length) incomplete.push(key);
  }
  return { totals, incomplete };
}

export interface GoalProgress {
  actual: number | null;
  goal: number | null;
  remaining: number | null;
  percent: number | null;
}

const GOAL_KEYS = ['kcal', 'protein', 'carbohydrates', 'fat', 'fiber', 'sugars', 'saturated_fat', 'salt'] as const;

/** Actual against goal for every nutrient that has either. */
export function progressAgainstGoals(totals: Nutrients, goals: Goals | null): Partial<Record<NutrientKey, GoalProgress>> {
  const out: Partial<Record<NutrientKey, GoalProgress>> = {};
  for (const key of GOAL_KEYS) {
    const actual = totals[key];
    const goal = goals?.[key] ?? null;
    if (actual === null && goal === null) continue;
    out[key] = {
      actual,
      goal,
      remaining: actual !== null && goal !== null ? round(goal - actual, 1) : null,
      percent: actual !== null && goal !== null && goal > 0 ? Math.round((actual / goal) * 100) : null,
    };
  }
  return out;
}

/** 1 kcal = 4.184 kJ, the conversion the site's own goal form uses. */
export const kcalToKj = (kcal: number): number => Math.round(kcal * 4.184);
export const kjToKcal = (kj: number): number => Math.round(kj / 4.184);
