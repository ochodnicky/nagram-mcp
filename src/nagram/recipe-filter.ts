/**
 * The recipe filter of the site's "Recepty" page: how it becomes a query string
 * (what GET /recipe understands) and how the site stores a named filter
 * ("Filtry", POST /user_filter) — as the state of the filter form, not as a
 * query. Both shapes were read off the site's own web app and checked live.
 */

import { isRecord, NagramError } from './util.js';

export const DIET_TYPES = [
  'Without restrictions',
  'Sparing',
  'Restricted fat',
  'Restricted remains',
  'Diabetic',
  'Gluten free',
  'Lactose intolerant',
  'Cow protein allergy',
  'Dysphagia',
  'Nutritional',
  'Diet for gout',
  'For high cholesterol',
  'For pregnant and breastfeeding',
] as const;
export const DIETARY_PREFERENCES = ['All', 'Pescetarian', 'Vegetarian', 'Vegan'] as const;
export const DIETARY_GOALS = ['Weight maintain', 'Weight loss', 'Weight gain', 'Eat healthy'] as const;
export const RECIPE_MEAL_TYPES = ['Breakfast', 'Snack', 'Lunch', 'Dinner', 'Dessert', 'Soup', 'Drinks'] as const;
export const COOKING_TYPES = ['Warm', 'Cold'] as const;
export const DIFFICULTIES = ['Easy', 'Medium', 'Difficult'] as const;

/** What the results can be ordered by, and the site's field for it. */
export const ORDER_FIELDS = {
  newest: 'created_at',
  calories: 'calories_in_total',
  protein: 'protein_in_total',
  carbohydrates: 'carbohydrates_in_total',
  fat: 'fat_in_total',
  sugars: 'sugars_in_total',
  salt: 'salt_in_total',
  fiber: 'fiber_in_total',
  time: 'time_minutes',
} as const;
export type OrderBy = keyof typeof ORDER_FIELDS;

/** The limits of the site's sliders: a value at the end of a slider means "no limit". */
export const TIME_SLIDER = { min: 10, max: 120 } as const;
export const KCAL_SLIDER = { min: 50, max: 850 } as const;

export interface RecipeFilter {
  diet?: (typeof DIET_TYPES)[number];
  dietary_preference?: (typeof DIETARY_PREFERENCES)[number];
  dietary_goal?: (typeof DIETARY_GOALS)[number];
  meal_types?: Array<(typeof RECIPE_MEAL_TYPES)[number]>;
  cooking_type?: Array<(typeof COOKING_TYPES)[number]>;
  difficulty?: Array<(typeof DIFFICULTIES)[number]>;
  time_min?: number;
  time_max?: number;
  /** Per portion. */
  kcal_min?: number;
  kcal_max?: number;
  order_by?: OrderBy;
  /** "desc" puts the highest value first. Defaults to "asc" (lowest first), except for "newest", which defaults to "desc". */
  order_direction?: 'asc' | 'desc';
  /** Food ids (search_food). */
  must_ingredients?: string[];
  pantry_ingredients?: string[];
  exclude_ingredients?: string[];
}

/** Whether the filter orders from the highest value (or the newest recipe) down. */
const isDesc = (f: RecipeFilter): boolean => (f.order_direction ? f.order_direction === 'desc' : f.order_by === 'newest');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function checkFilter(f: RecipeFilter): void {
  if (f.time_min !== undefined && f.time_max !== undefined && f.time_min > f.time_max) throw new NagramError('time_min is greater than time_max.');
  if (f.kcal_min !== undefined && f.kcal_max !== undefined && f.kcal_min > f.kcal_max) throw new NagramError('kcal_min is greater than kcal_max.');
  for (const key of ['must_ingredients', 'pantry_ingredients', 'exclude_ingredients'] as const) {
    for (const id of f[key] ?? []) if (!UUID.test(id)) throw new NagramError(`${key}: "${id}" is not a food_id (get them from search_food).`);
  }
}

/** True when the filter narrows nothing and orders nothing (what is merely the site's default does not count). */
export function isEmptyFilter(f: RecipeFilter): boolean {
  const all = (list: readonly string[] | undefined, size: number) => !list || new Set(list).size === 0 || new Set(list).size === size;
  return (
    (f.diet === undefined || f.diet === 'Without restrictions') &&
    (f.dietary_preference === undefined || f.dietary_preference === 'All') &&
    (f.dietary_goal === undefined || f.dietary_goal === 'Weight maintain') &&
    !f.meal_types?.length &&
    all(f.cooking_type, COOKING_TYPES.length) &&
    all(f.difficulty, DIFFICULTIES.length) &&
    f.time_min === undefined &&
    f.time_max === undefined &&
    f.kcal_min === undefined &&
    f.kcal_max === undefined &&
    f.order_by === undefined && // a direction alone orders nothing
    !f.must_ingredients?.length &&
    !f.pantry_ingredients?.length &&
    !f.exclude_ingredients?.length
  );
}

/** The query string the recipe list is asked with (without limit, offset and search). */
export function filterToQuery(f: RecipeFilter): URLSearchParams {
  checkFilter(f);
  const q = new URLSearchParams();
  // Always sent, as the site's page does: without it the list also holds a variant of every recipe made for another diet, so each shows up twice.
  q.set('diet_types', f.diet ?? 'Without restrictions');
  if (f.dietary_preference && f.dietary_preference !== 'All') q.set('dietary_preference', f.dietary_preference);
  // The site's "Eat healthy" is the weight-loss filter.
  if (f.dietary_goal && f.dietary_goal !== 'Weight maintain') q.set('dietary_goal', f.dietary_goal === 'Eat healthy' ? 'Weight loss' : f.dietary_goal);
  if (f.meal_types?.length) q.set('meal_types', [...new Set(f.meal_types)].join(','));
  const cooking = [...new Set(f.cooking_type ?? [])];
  if (cooking.length === 1) q.set('cooking_type', cooking[0] as string);
  const difficulty = [...new Set(f.difficulty ?? [])];
  if (difficulty.length > 0 && difficulty.length < DIFFICULTIES.length) q.set('difficulty', difficulty.join(','));
  if (f.time_min !== undefined) q.set('time_minutes__gte', String(f.time_min));
  if (f.time_max !== undefined) q.set('time_minutes__lte', String(f.time_max));
  if (f.kcal_min !== undefined) q.set('calories__gte', String(f.kcal_min));
  if (f.kcal_max !== undefined) q.set('calories__lte', String(f.kcal_max));
  if (f.order_by) q.set('order', `${isDesc(f) ? '-' : ''}${ORDER_FIELDS[f.order_by]}`);
  for (const key of ['must_ingredients', 'pantry_ingredients', 'exclude_ingredients'] as const) if (f[key]?.length) q.set(key, [...new Set(f[key])].join(','));
  return q;
}

/** `b` over `a`: what `b` says wins, what it leaves out stays. */
export function mergeFilters(a: RecipeFilter, b: RecipeFilter): RecipeFilter {
  const out: Record<string, unknown> = { ...a };
  for (const [k, v] of Object.entries(b)) if (v !== undefined) out[k] = v;
  // A new order field does not inherit the direction that went with the old one ("highest protein" is not "slowest").
  if (b.order_by !== undefined && b.order_direction === undefined) delete out['order_direction'];
  return out as RecipeFilter;
}

// ---------------------------------------------------------------- the site's stored form

/** The form state the site stores a named filter as. */
export function filterToStored(name: string, f: RecipeFilter, user: string): Record<string, unknown> {
  checkFilter(f);
  if (f.must_ingredients?.length || f.pantry_ingredients?.length || f.exclude_ingredients?.length) {
    throw new NagramError('A saved filter cannot hold foods: the site keeps them as full records only its own form can build. Use them in search_recipes directly.');
  }
  const outside = (v: number | undefined, slider: { min: number; max: number }) => v !== undefined && (v < slider.min || v > slider.max);
  if (outside(f.time_min, TIME_SLIDER) || outside(f.time_max, TIME_SLIDER)) throw new NagramError(`The site stores a time between ${TIME_SLIDER.min} and ${TIME_SLIDER.max} minutes in a saved filter (the end of a slider means no limit).`);
  if (outside(f.kcal_min, KCAL_SLIDER) || outside(f.kcal_max, KCAL_SLIDER)) throw new NagramError(`The site stores calories between ${KCAL_SLIDER.min} and ${KCAL_SLIDER.max} kcal per portion in a saved filter.`);
  const order = f.order_by ? ORDER_FIELDS[f.order_by] : null;
  const desc = isDesc(f);
  // The site's form shows "newest" the other way round than the query asks for it.
  const direction = order === null ? null : (order === 'created_at' ? !desc : desc) ? '-' : '+';
  return {
    name,
    diet_types: f.diet ?? 'Without restrictions',
    dietary_preference: f.dietary_preference ?? 'All',
    dietary_goal: f.dietary_goal ?? 'Weight maintain',
    meal_types: f.meal_types ?? [],
    cooking_type: f.cooking_type?.length ? f.cooking_type : [...COOKING_TYPES],
    difficulty: f.difficulty?.length ? f.difficulty : [...DIFFICULTIES],
    time_minutes: [f.time_min ?? TIME_SLIDER.min, f.time_max ?? TIME_SLIDER.max],
    calorie_span: [f.kcal_min ?? KCAL_SLIDER.min, f.kcal_max ?? KCAL_SLIDER.max],
    orderingVar: order,
    orderingDirection: direction,
    must_ingredients: [],
    pantry_ingredients: [],
    exclude_ingredients: [],
    status: 'Approved',
    user,
  };
}

export interface SavedFilter {
  filter_id: string;
  name: string;
  criteria: RecipeFilter;
}

function oneOf<T extends string>(allowed: readonly T[], value: unknown): T | undefined {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : undefined;
}

function listOf<T extends string>(allowed: readonly T[], value: unknown): T[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list = value.filter((v): v is T => oneOf(allowed, v) !== undefined);
  return list.length > 0 ? list : undefined;
}

/** The foods of a stored filter: the site keeps them as records with a `guid` (or as plain ids). */
function foodIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const ids = value.map(v => (typeof v === 'string' ? v : isRecord(v) && typeof v['guid'] === 'string' ? v['guid'] : null)).filter((v): v is string => v !== null && UUID.test(v));
  return ids.length > 0 ? ids : undefined;
}

function range(value: unknown, slider: { min: number; max: number }): { min?: number; max?: number } {
  if (!Array.isArray(value) || value.length !== 2) return {};
  const [lo, hi] = value;
  return {
    min: typeof lo === 'number' && lo > slider.min ? lo : undefined,
    max: typeof hi === 'number' && hi < slider.max ? hi : undefined,
  };
}

export function parseSavedFilter(raw: unknown): SavedFilter | null {
  if (!isRecord(raw) || typeof raw['guid'] !== 'string' || typeof raw['name'] !== 'string') return null;
  const time = range(raw['time_minutes'], TIME_SLIDER);
  const kcal = range(raw['calorie_span'], KCAL_SLIDER);
  const field = Object.entries(ORDER_FIELDS).find(([, v]) => v === raw['orderingVar'])?.[0] as OrderBy | undefined;
  const dir = raw['orderingDirection'];
  const cooking = listOf(COOKING_TYPES, raw['cooking_type']);
  const difficulty = listOf(DIFFICULTIES, raw['difficulty']);
  const criteria: RecipeFilter = {
    diet: oneOf(DIET_TYPES, raw['diet_types']),
    dietary_preference: oneOf(DIETARY_PREFERENCES, raw['dietary_preference']),
    dietary_goal: oneOf(DIETARY_GOALS, raw['dietary_goal']),
    meal_types: listOf(RECIPE_MEAL_TYPES, raw['meal_types']),
    cooking_type: cooking && cooking.length < COOKING_TYPES.length ? cooking : undefined,
    difficulty: difficulty && difficulty.length < DIFFICULTIES.length ? difficulty : undefined,
    time_min: time.min,
    time_max: time.max,
    kcal_min: kcal.min,
    kcal_max: kcal.max,
    must_ingredients: foodIds(raw['must_ingredients']),
    pantry_ingredients: foodIds(raw['pantry_ingredients']),
    exclude_ingredients: foodIds(raw['exclude_ingredients']),
  };
  if (field && (dir === '+' || dir === '-')) {
    criteria.order_by = field;
    criteria.order_direction = (dir === '-') !== (field === 'newest') ? 'desc' : 'asc';
  }
  for (const k of Object.keys(criteria) as Array<keyof RecipeFilter>) if (criteria[k] === undefined) delete criteria[k];
  return { filter_id: raw['guid'], name: raw['name'], criteria };
}
