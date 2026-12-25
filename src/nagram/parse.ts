/**
 * Turns the site's JSON into the shapes in types.ts. The site is tolerant of
 * missing fields and so are these: anything absent or malformed becomes null
 * rather than an exception, and never a made-up 0.
 */

import { emptyNutrients, scaleNutrients, sumNutrients } from './nutrition.js';
import {
  type BodyRecord,
  type DiaryActivity,
  type DiaryDay,
  type DiaryEntry,
  type DiaryMeal,
  type Food,
  type Goals,
  type Nutrients,
  type Recipe,
  type RecipeSummary,
  type SavedMeal,
  type Serving,
  SERVING_NAMES,
  type ModifiedRecipe,
  type StatsDay,
  type WaterLog,
  UNIT_FROM_SITE,
} from './types.js';
import { isRecord, num, round } from './util.js';

type Raw = Record<string, unknown>;

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const positive = (n: number | null): number | null => (n !== null && n > 0 ? n : null);
const rawList = (v: unknown): Raw[] => (Array.isArray(v) ? v.filter(isRecord) : []);

export const unitOf = (weightUnits: unknown): string => {
  const raw = typeof weightUnits === 'string' ? weightUnits : '';
  return UNIT_FROM_SITE[raw] ?? (raw === '' ? 'g' : raw.toLowerCase());
};

/** Nutrition from a food or diary line (`calories`, `saturated_fats`, ...). */
function lineNutrients(raw: Raw): Nutrients {
  return {
    kcal: num(raw['calories']),
    protein: num(raw['protein']),
    carbohydrates: num(raw['carbohydrates']),
    fat: num(raw['fat']),
    fiber: num(raw['fiber']),
    sugars: num(raw['sugars']),
    saturated_fat: num(raw['saturated_fats']),
    salt: num(raw['salt']),
  };
}

/** Nutrition from a recipe (`calories_in_total`, ...). */
function recipeNutrients(raw: Raw): Nutrients {
  return {
    kcal: num(raw['calories_in_total']),
    protein: num(raw['protein_in_total']),
    carbohydrates: num(raw['carbohydrates_in_total']),
    fat: num(raw['fat_in_total']),
    fiber: num(raw['fiber_in_total']),
    sugars: num(raw['sugars_in_total']),
    saturated_fat: num(raw['saturated_fats_in_total']),
    salt: num(raw['salt_in_total']),
  };
}

/** Only float noise is removed (3 decimals): a salt value of 0.04 g must not become 0, or sums and rankings would understate it. */
const rounded = (n: Nutrients): Nutrients => scaleNutrients(n, 1, 3);

/** `serving_options` of a food. Its `grams` is in the food's own unit: grams, millilitres or pieces. */
function parseServings(value: unknown): Serving[] {
  const order = Object.keys(SERVING_NAMES);
  const rank = (kind: string) => (order.includes(kind) ? order.indexOf(kind) : order.length);
  const out: Serving[] = [];
  for (const o of rawList(value)) {
    const serving = str(o['kind']);
    const amount = positive(num(o['grams']));
    if (!serving || amount === null || out.some(s => s.serving === serving)) continue;
    out.push({ serving, name: SERVING_NAMES[serving] ?? serving, amount, estimate: o['confidence'] === 'low' });
  }
  return out.sort((a, b) => rank(a.serving) - rank(b.serving));
}

export function parseFood(raw: Raw): Food | null {
  const id = str(raw['guid']);
  const name = str(raw['name']);
  if (!id || !name) return null;
  const unit = unitOf(raw['weight_units']);
  const perAmount = num(raw['amount']) ?? (unit === 'piece' ? 1 : 100);
  const nutrients = rounded(lineNutrients(raw));
  const portion = num(raw['portion_size']);
  return {
    food_id: id,
    name,
    unit,
    per_amount: perAmount,
    nutrients,
    portion_size: portion,
    package_size: num(raw['package_size']),
    per_portion: portion !== null && portion > 0 && perAmount > 0 ? scaleNutrients(lineNutrients(raw), portion / perAmount, 2) : null,
    servings: parseServings(raw['serving_options']),
    is_own: raw['is_own'] === true,
    status: str(raw['status']) ?? 'Approved',
    approximate: raw['macro_specification'] === 'approximate_values',
    last_amount: num(raw['last_inserted_amount']),
    sub_food_category: str(raw['sub_food_category']),
  };
}

export function parseRecipeSummary(raw: Raw): RecipeSummary | null {
  const id = str(raw['guid']);
  const name = str(raw['name']);
  const slug = str(raw['slug']);
  if (!id || !name || !slug) return null;
  return {
    recipe_id: id,
    slug,
    name,
    time_minutes: num(raw['time_minutes']),
    difficulty: str(raw['difficulty']),
    meal_types: Array.isArray(raw['meal_types']) ? raw['meal_types'].filter((m): m is string => typeof m === 'string') : [],
    per_portion: rounded(recipeNutrients(raw)),
    ideal_portions: num(raw['portion_size']),
    grams_per_portion: positive(num(raw['grams_per_portion'])),
    status: str(raw['status']),
  };
}

export function parseModifiedRecipe(raw: Raw): ModifiedRecipe | null {
  const summary = parseRecipeSummary(raw);
  if (!summary) return null;
  return { ...summary, original_slug: str(raw['og_recipe_slug']) };
}

export function parseRecipe(raw: Raw): Recipe | null {
  const summary = parseRecipeSummary(raw);
  if (!summary) return null;
  const stepsRaw = isRecord(raw['steps']) ? raw['steps'] : {};
  // Step "0" is a standing note about the ideal portion count, not a cooking step.
  const steps = Object.keys(stepsRaw)
    .filter(k => k !== '0')
    .sort((a, b) => Number(a) - Number(b))
    .map(k => {
      const s = stepsRaw[k];
      return isRecord(s) ? (str(s['step_text']) ?? '') : '';
    })
    .filter(s => s !== '');
  const ingredients = rawList(raw['ingredients']).map(i => ({
    food_id: str(i['ingredient']),
    name: str(i['name']) ?? '',
    amount: num(i['amount']),
    unit: unitOf(i['weight_units']),
    nutrients: isRecord(i['macros']) ? rounded(lineNutrients(i['macros'])) : emptyNutrients(),
    counted: i['count_macros'] !== false,
    category: str(i['sub_food_category']),
  }));
  return {
    ...summary,
    cooking_type: str(raw['cooking_type']),
    steps,
    ingredients,
    diet_types: Array.isArray(raw['diet_types']) ? raw['diet_types'].filter((d): d is string => typeof d === 'string') : [],
  };
}

/** A food line of a meal (`ingredients` of `meal_day`, or the answer to POST/PATCH meal_ingredient). */
export function parseFoodEntry(raw: Raw): DiaryEntry | null {
  const id = str(raw['guid']);
  const item = str(raw['ingredient_guid']);
  if (!id || !item) return null;
  return {
    entry_id: id,
    kind: 'food',
    item_id: item,
    name: str(raw['name']) ?? '',
    amount: num(raw['amount']),
    unit: unitOf(raw['weight_units']),
    nutrients: rounded(lineNutrients(raw)),
    approximate: raw['macro_specification'] === 'approximate_values',
    sub_food_category: str(raw['sub_food_category']),
  };
}

/** A recipe line of a meal (`recipes` of `meal_day`, or the answer to POST/PATCH meal_recipe). */
export function parseRecipeEntry(raw: Raw): DiaryEntry | null {
  const id = str(raw['guid']);
  const item = str(raw['recipe_guid']);
  if (!id || !item) return null;
  return {
    entry_id: id,
    kind: 'recipe',
    item_id: item,
    name: str(raw['name']) ?? '',
    amount: num(raw['portion_size']),
    unit: 'portion',
    nutrients: rounded(recipeNutrients(raw)),
    approximate: false,
    sub_food_category: null,
    recipe: {
      portions: num(raw['portion_size']),
      cooked_grams: positive(num(raw['in_cooked_grams'])),
      grams_per_portion: positive(num(raw['grams_per_portion'])),
      is_modification: raw['is_modification'] === true,
      slug: str(raw['slug']),
    },
  };
}

export function parseMeal(raw: Raw): DiaryMeal | null {
  const id = str(raw['guid']);
  if (!id) return null;
  const entries = [
    ...rawList(raw['ingredients']).map(parseFoodEntry),
    ...rawList(raw['recipes']).map(parseRecipeEntry),
  ].filter((e): e is DiaryEntry => e !== null);
  return { meal_id: id, meal_type: str(raw['meal_type']) ?? 'Snack', entries };
}

export function parseGoals(raw: unknown): Goals | null {
  if (!isRecord(raw)) return null;
  return {
    kcal: num(raw['calories']),
    kilojoules: num(raw['kilojoules']),
    protein: num(raw['protein']),
    carbohydrates: num(raw['carbohydrates']),
    fat: num(raw['fat']),
    fiber: num(raw['fiber']),
    sugars: num(raw['sugars']),
    saturated_fat: num(raw['saturated_fats']),
    salt: num(raw['salt']),
  };
}

export function parseWaterLog(raw: Raw): WaterLog | null {
  const id = str(raw['guid']);
  if (!id) return null;
  return { water_log_id: id, name: str(raw['log_name']) ?? '', amount_ml: num(raw['amount']), entry_id: str(raw['ingredient_guid']) };
}

export function parseActivity(raw: Raw): DiaryActivity | null {
  const id = str(raw['guid']);
  if (!id) return null;
  return {
    activity_id: id,
    activity: str(raw['activity']) ?? '',
    intensity: str(raw['intensity']),
    minutes: num(raw['time_minutes']),
    steps: num(raw['steps']),
    energy_burnt: num(raw['energy_burnt']),
    energy_unit: str(raw['energy_unit']),
  };
}

/** A `meal_day/{date}` payload. The site answers 404 with a stub (goals and water goal only) for an empty day. */
export function parseDay(date: string, raw: unknown, exists: boolean): DiaryDay {
  const r = isRecord(raw) ? raw : {};
  const meals = rawList(r['meals']).map(parseMeal).filter((m): m is DiaryMeal => m !== null);
  return {
    date,
    exists,
    meals,
    goals: parseGoals(r['day_goals']),
    note: str(r['note']),
    water_goal_ml: num(r['water_intake_goal']),
    water_logs: rawList(r['water_intake_logs']).map(parseWaterLog).filter((w): w is WaterLog => w !== null),
    activities: rawList(r['activity_logs']).map(parseActivity).filter((a): a is DiaryActivity => a !== null),
    calories_burned: num(r['calories_burned']),
    basal_calories: num(r['basal_calories']),
    weight: num(r['weight']),
  };
}

export function parseBody(raw: Raw): BodyRecord | null {
  const date = str(raw['date']);
  if (!date) return null;
  return {
    date,
    weight: num(raw['weight']),
    muscle_mass: num(raw['muscle_mass']),
    body_fat: num(raw['body_fat']),
    waist: num(raw['waist_girth']),
    hips: num(raw['hips_girth']),
    chest: num(raw['chest_girth']),
    thigh: num(raw['thigh_girth']),
    arm: num(raw['arm_girth']),
  };
}

export function parseSavedMeal(raw: Raw): SavedMeal | null {
  const meal = parseMeal(raw);
  if (!meal) return null;
  return {
    meal_id: meal.meal_id,
    name: str(raw['name']),
    meal_type: meal.meal_type,
    entries: meal.entries,
    totals: sumNutrients(meal.entries.map(e => e.nutrients)).totals,
  };
}

const STATS_NUTRIENTS: Array<[string, keyof Nutrients]> = [
  ['calories', 'kcal'],
  ['protein', 'protein'],
  ['carbohydrates', 'carbohydrates'],
  ['fat', 'fat'],
  ['fiber', 'fiber'],
  ['sugars', 'sugars'],
  ['saturated_fats', 'saturated_fat'],
  ['salt', 'salt'],
];

/** The `macros` block of `weight_trend` (series of {x: date, y: value}) regrouped per day. */
export function parseStats(raw: unknown): { days: StatsDay[]; weights: Array<{ date: string; kg: number }> } {
  const macros = isRecord(raw) && isRecord(raw['macros']) ? raw['macros'] : {};
  const byDate = new Map<string, StatsDay>();
  const day = (date: string): StatsDay => {
    let d = byDate.get(date);
    if (!d) {
      d = { date, nutrients: emptyNutrients(), water_l: null };
      byDate.set(date, d);
    }
    return d;
  };
  const points = (key: string): Array<{ date: string; y: number }> =>
    (Array.isArray(macros[key]) ? (macros[key] as unknown[]) : []).filter(isRecord).flatMap(p => {
      const date = str(p['x']);
      const y = num(p['y']);
      return date && y !== null ? [{ date, y }] : [];
    });
  for (const [siteKey, key] of STATS_NUTRIENTS) {
    for (const p of points(siteKey)) day(p.date).nutrients[key] = round(p.y, 1);
  }
  for (const p of points('total_water_intake')) day(p.date).water_l = round(p.y, 2);
  const weights = points('weight').map(p => ({ date: p.date, kg: p.y }));
  return { days: [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)), weights };
}
