/** CSV export of diary lines. Dot as decimal separator, unknown value = empty cell. */

import { type DayOutcome, MEALS, NUTRIENT_KEYS, type MealType } from './types.js';

const HEADER = ['date', 'meal', 'type', 'name', 'amount', 'unit', ...NUTRIENT_KEYS];

/** Quotes a cell; a leading = + - @ would be run as a formula by spreadsheets, so it is defused with an apostrophe. */
function cell(value: string | number | null): string {
  if (value === null) return '';
  let s = String(value);
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function entriesToCsv(outcomes: DayOutcome[]): { csv: string; rows: number } {
  const lines = [HEADER.join(',')];
  for (const o of outcomes) {
    if (o.status !== 'filled') continue;
    for (const meal of o.day.meals) {
      const label = MEALS[meal.meal_type as MealType] ?? String(meal.meal_type);
      for (const e of meal.entries) {
        lines.push(
          [o.date, label, e.kind, e.name, e.amount, e.unit, ...NUTRIENT_KEYS.map(k => e.nutrients[k])]
            .map(c => cell(c as string | number | null))
            .join(','),
        );
      }
    }
  }
  return { csv: lines.join('\n') + '\n', rows: lines.length - 1 };
}
