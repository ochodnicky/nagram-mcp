/** Averages over the site's own per-day statistics (weight_trend). */

import { NUTRIENT_KEYS, type Nutrients, type StatsDay } from './types.js';
import { emptyNutrients } from './nutrition.js';
import { round } from './util.js';

export interface StatsSummary {
  /** Days the site had figures for (days with nothing logged are absent, not zero). */
  days_with_data: number;
  /** Days that went into the averages: every day with data except today, which is still being filled in. */
  days_averaged: number;
  today_excluded: boolean;
  average: Nutrients;
  average_water_l: number | null;
}

export function summarizeStats(days: StatsDay[], today: string): StatsSummary {
  const used = days.filter(d => d.date !== today && d.nutrients.kcal !== null && d.nutrients.kcal > 0);
  const average = emptyNutrients();
  for (const key of NUTRIENT_KEYS) {
    const known = used.map(d => d.nutrients[key]).filter((v): v is number => v !== null);
    average[key] = known.length === 0 ? null : round(known.reduce((a, b) => a + b, 0) / known.length, 1);
  }
  const water = used.map(d => d.water_l).filter((v): v is number => v !== null);
  return {
    days_with_data: days.length,
    days_averaged: used.length,
    today_excluded: days.some(d => d.date === today),
    average,
    average_water_l: water.length === 0 ? null : round(water.reduce((a, b) => a + b, 0) / water.length, 2),
  };
}
