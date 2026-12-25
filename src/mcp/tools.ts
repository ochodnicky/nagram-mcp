/**
 * The tool surface the model sees.
 *
 * Designed around one flow: "I ate 3 eggs" → search_food → log_food. Descriptions
 * are prescriptive about *when* to call each tool, because that is what drives
 * correct tool selection.
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { isoDate, mealType } from './schema.js';
import {
  type DiaryDay,
  type DiaryEntry,
  type Food,
  MAX_BODY_DAYS,
  MAX_EXPORT_DAYS,
  MAX_RANGE_DAYS,
  MAX_RANKING_DAYS,
  MAX_STATS_DAYS,
  MEALS,
  type MealType,
  NagramClient,
  NagramError,
  NUTRIENT_KEYS,
  type Nutrients,
  type RecipeSummary,
  assertCalendarDate,
  shiftDate,
  todayPrague,
  withCallContext,
  SERVING_NAMES,
} from '../nagram/client.js';
import { entriesToCsv } from '../nagram/export.js';
import {
  COOKING_TYPES,
  DIET_TYPES,
  DIETARY_GOALS,
  DIETARY_PREFERENCES,
  DIFFICULTIES,
  ORDER_FIELDS,
  RECIPE_MEAL_TYPES,
  mergeFilters,
  type RecipeFilter,
} from '../nagram/recipe-filter.js';
import { progressAgainstGoals, sumNutrients } from '../nagram/nutrition.js';
import { entryQuantity, recipeWeight, type RecipeWeight } from '../nagram/recipe-weight.js';
import { RANKABLE_NUTRIENTS, rankNutrient } from '../nagram/ranking.js';
import { summarizeStats } from '../nagram/stats.js';

const zeroNutrients = (): Nutrients => ({ kcal: 0, protein: 0, carbohydrates: 0, fat: 0, fiber: 0, sugars: 0, saturated_fat: 0, salt: 0 });

/**
 * Behaviour hints every tool carries. Clients act on them: Claude and ChatGPT
 * ask before a non-read-only call, Codex's "writes" approval mode prompts only
 * for tools not marked read-only, and the connector directories require them.
 * `openWorldHint` is false throughout: every tool works on one private account
 * on one site, not on the open web.
 */
export const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
/** Adds something new; calling twice adds it twice. */
export const ADD = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
/** Adds or removes a marker (a favourite); calling twice changes nothing more. */
export const ADD_IDEMPOTENT = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
/** Replaces or deletes existing data; repeating it with the same arguments has no further effect. */
export const OVERWRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;
/** Replaces or deletes existing data, and repeating it changes it again. */
export const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;

const dateDescription = 'Day, yyyy-MM-dd. Omit for today; give it for any other day.';
const day = (d?: string): string => assertCalendarDate(d ?? todayPrague());

/**
 * A tool result as structured content plus the same JSON as text. Clients that
 * read `structuredContent` (ChatGPT apps, Codex) get the object; the text block
 * is the spec's backwards-compatible copy for those that only read `content`.
 * Compact JSON: indentation would cost a quarter of the tokens and tell the
 * model nothing.
 */
function json(value: object) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
    structuredContent: value as Record<string, unknown>,
  };
}

function failure(error: unknown) {
  return {
    content: [{ type: 'text' as const, text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
    isError: true,
  };
}

type ToolResult = { content: Array<{ type: 'text'; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };

/** Which tools are read-only, filled in as they are registered; `guard` reads it when a call arrives. */
const readOnlyTools = new Set<string>();

/** The bit of the SDK's per-call context the handlers use: the call's cancellation signal. */
type CallCtx = { mcpReq?: { signal?: AbortSignal } } | undefined;

/**
 * Wraps a tool handler so every call lands in the container log with its
 * arguments and outcome, and every throw becomes an in-band tool error.
 * Without this, a failing tool is invisible from the server side.
 *
 * It also runs the handler inside the call context (see `withCallContext`):
 * a read-only tool's requests to the site stop when the MCP client cancels the
 * call or disconnects; a write is never abandoned half-way, only timed out.
 */
function guard<Args>(name: string, fn: (args: Args) => Promise<ToolResult>) {
  return async (args: Args, ctx?: CallCtx) => {
    const readOnly = readOnlyTools.has(name);
    try {
      const result = await withCallContext({ readOnly, signal: readOnly ? ctx?.mcpReq?.signal : undefined }, () => fn(args));
      console.log(`[tool] ${name} ${JSON.stringify(loggableArgs(args))} -> ok`);
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[tool] ${name} ${JSON.stringify(loggableArgs(args))} -> ${message}`);
      return failure(error);
    }
  };
}

/**
 * A tool declared WITHOUT an input schema receives the SDK's request context as
 * its first argument — including the caller's OAuth access token and request
 * headers. Every tool here declares one, but if that ever changes the context
 * must never reach a log line, so such an object is logged as empty. SDK v2
 * puts it under `mcpReq` / `http`; v1 used `signal` / `authInfo` / `requestInfo`.
 * Real arguments (parsed by zod) never carry these keys.
 */
export function loggableArgs(args: unknown): unknown {
  if (typeof args === 'object' && args !== null && ['mcpReq', 'http', 'signal', 'authInfo', 'requestInfo'].some(k => k in args)) return {};
  return redact(args);
}

/** Health data the container log has no business keeping: free-text notes and body measurements. */
const PRIVATE_KEYS = ['note', 'weight', 'muscle_mass', 'body_fat', 'waist', 'hips', 'chest', 'thigh', 'arm'];
function redact(args: unknown): unknown {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return args;
  return Object.fromEntries(Object.entries(args).map(([k, v]) => [k, PRIVATE_KEYS.includes(k) ? '[not logged]' : v]));
}

const servingInput = () =>
  z.string().min(1).optional().describe(`A named serving from the food's "servings" (${Object.keys(SERVING_NAMES).join(', ')}), instead of amount or portions.`);
const countInput = () => z.number().positive().optional().describe('How many of that serving (2 = two slices). Defaults to 1. Only with serving.');

// ----------------------------------------------------------------- output shapes

const NO_ID_HINT = 'Ids come from search_food, list_my_foods or get_day.';

function foodOut(f: Food) {
  return {
    food_id: f.food_id,
    name: f.name,
    unit: f.unit,
    nutrition_per: { amount: f.per_amount, unit: f.unit },
    nutrition: f.nutrients,
    default_portion: f.portion_size === null ? null : { amount: f.portion_size, unit: f.unit, nutrition: f.per_portion },
    package_size: f.package_size,
    servings: f.servings.length ? f.servings.map(s => ({ serving: s.serving, name: s.name, amount: s.amount, unit: f.unit, estimate: s.estimate || undefined })) : undefined,
    is_own: f.is_own || undefined,
    approximate: f.approximate || undefined,
    last_logged_amount: f.last_amount ?? undefined,
  };
}

/** The weight of the finished dish and its nutrition per 100 g, for logging in grams. */
function weightOut(w: RecipeWeight | null) {
  if (!w) return null;
  return {
    source: w.source === 'recipe' ? 'set on the recipe' : 'estimated from the ingredients',
    grams_per_portion: w.grams_per_portion,
    total_grams: w.total_grams ?? undefined,
    nutrition_per_100g: w.per_100g,
    notes: w.notes.length ? w.notes : undefined,
  };
}

const NO_WEIGHT = 'No weight of the finished dish is known, so it cannot be logged in grams (log portions, or set finished_weight_g on an own recipe).';

/** A recipe with its weight: pass the weight to say what is known (null = looked for and not known), omit it to show only a weight the recipe itself carries. */
function recipeOut(r: RecipeSummary, weight?: RecipeWeight | null) {
  const w = weight === undefined ? recipeWeight(r, null) : weight;
  return {
    recipe_id: r.recipe_id,
    slug: r.slug,
    name: r.name,
    time_minutes: r.time_minutes,
    difficulty: r.difficulty,
    meal_types: r.meal_types,
    nutrition_per_portion: r.per_portion,
    ideal_portions: r.ideal_portions,
    status: r.status && r.status !== 'Approved' ? r.status : undefined,
    ...(weight !== undefined || w ? { weight: weightOut(w), weight_note: w ? undefined : NO_WEIGHT } : {}),
  };
}

function entryOut(e: DiaryEntry) {
  const q = entryQuantity(e);
  return {
    entry_id: e.entry_id,
    kind: e.kind,
    name: e.name,
    // For a recipe line amount/unit are the portions; the fields below say how it was written down and what that is in grams.
    amount: e.amount,
    unit: e.unit,
    ...(q
      ? {
          logged_in: q.logged_in,
          portions: q.portions,
          grams: q.grams ?? undefined,
          grams_per_portion: q.grams_per_portion ?? undefined,
          modified_recipe: e.recipe?.is_modification || undefined,
        }
      : {}),
    nutrients: e.nutrients,
    approximate: e.approximate || undefined,
  };
}

/** "name 220 g" for a line written in grams, else "name 1.5 portion". */
function entryLabel(e: ReturnType<typeof entryOut>): string {
  return e.logged_in === 'grams' && e.grams !== undefined ? `${e.name} ${e.grams} g` : `${e.name} ${e.amount ?? '?'} ${e.unit}`;
}

function dayOut(d: DiaryDay, detail: 'full' | 'brief' = 'full') {
  const lines = d.meals.flatMap(m => m.entries);
  const summed = sumNutrients(lines.map(e => e.nutrients));
  // A day with no lines has eaten nothing: its totals are 0, not unknown (so "what is left" is the whole goal).
  const totals = lines.length === 0 ? zeroNutrients() : summed.totals;
  const incomplete = summed.incomplete;
  const totalMl = d.water_logs.reduce((s, w) => s + (w.amount_ml ?? 0), 0);
  const base = {
    date: d.date,
    entry_count: lines.length,
    totals,
    incomplete_nutrients: incomplete.length ? incomplete : undefined,
    goals: d.goals,
    progress: progressAgainstGoals(totals, d.goals),
    water: { goal_ml: d.water_goal_ml, drunk_ml: totalMl, logs: d.water_logs.map(w => ({ water_log_id: w.water_log_id, name: w.name, amount_ml: w.amount_ml, mirrors_entry: w.entry_id ?? undefined })) },
    energy_out: { activity_kcal: d.calories_burned, basal_kcal: d.basal_calories },
    activities: d.activities,
    note: d.note ?? undefined,
    weight_kg: d.weight ?? undefined,
  };
  const meals = d.meals
    .filter(m => m.entries.length > 0)
    .map(m => ({
      meal_id: m.meal_id,
      meal_type: m.meal_type,
      label: MEALS[m.meal_type as MealType] ?? undefined,
      totals: sumNutrients(m.entries.map(e => e.nutrients)).totals,
      entries: m.entries.map(entryOut),
    }));
  if (detail === 'brief') {
    return {
      date: base.date,
      entry_count: base.entry_count,
      totals: totals,
      incomplete_nutrients: base.incomplete_nutrients,
      goals: d.goals ? { kcal: d.goals.kcal, protein: d.goals.protein, carbohydrates: d.goals.carbohydrates, fat: d.goals.fat } : null,
      water_drunk_ml: totalMl,
      meals: meals.map(m => ({ meal_type: m.meal_type, kcal: m.totals.kcal, entries: m.entries.map(entryLabel) })),
    };
  }
  return { ...base, meals };
}

const READING_GUIDE =
  'Nutrient values are for the logged quantity (kcal; everything else in grams). null = the site does not know the value (it is not 0); ' +
  'a total with incomplete_nutrients counts only the lines that know it, so it is a minimum. Water: drinks are mirrored as water logs, drunk_ml is the day\'s total. ' +
  'energy_out is what the site computed (activity from a watch or phone; the basal figure of a day still running may be partial).';

const nutrientEnum = z.enum(RANKABLE_NUTRIENTS);

export function registerTools(server: McpServer, nagram: NagramClient): void {
  /** server.registerTool, recording which tools are read-only for `guard`. */
  const register = ((name: string, config: { annotations?: { readOnlyHint?: boolean } }, cb: unknown) => {
    if (config.annotations?.readOnlyHint === true) readOnlyTools.add(name);
    return (server.registerTool as (n: string, c: unknown, h: unknown) => unknown).call(server, name, config, cb);
  }) as McpServer['registerTool'];

  // =============================================================== finding food

  register(
    'search_food',
    {
      title: 'Search foods',
      description:
        'Find foods in the NaGram database by name or barcode. Call this first whenever the user mentions eating something, to get the food_id the other tools need. ' +
        'The database is Czech, so prefer Czech terms ("vejce" rather than "egg"); accents and case do not matter. A 13-digit EAN barcode resolves to the exact product. ' +
        'Each hit says what it is measured in (unit: g, ml or piece), what its nutrition refers to (100 g, 100 ml or 1 piece) and its default portion with the nutrition of that portion — ' +
        'so for "3 eggs" (unit piece) log amount 3. ' +
        'Many foods also list servings (slice, piece, scoop, glass, tablespoon...) with the size of one in the food\'s unit: for "two slices of bread" log serving "slice" with count 2.',
      inputSchema: z.object({
        query: z.string().min(1).describe('Food name (Czech works best) or a 13-digit EAN barcode.'),
        limit: z.number().int().min(1).max(30).optional().describe('Maximum results. Defaults to 10.'),
      }),
      annotations: READ,
    },
    guard('search_food', async ({ query, limit }) => {
      const { items, total } = await nagram.searchFoods(query, limit ?? 10);
      if (items.length === 0) return json({ results: [], hint: 'No matches. Try a different or more general Czech term, or create the food with create_own_food.' });
      return json({ results: items.map(foodOut), total_matches: total });
    }),
  );

  register(
    'get_food',
    {
      title: 'Get one food',
      description: 'Look up one food by its food_id: its unit, nutrition and default portion. Use it to answer "what is in this?" or to check a food before logging it. ' + NO_ID_HINT,
      inputSchema: z.object({ food_id: z.string().min(1).describe('The food id.') }),
      annotations: READ,
    },
    guard('get_food', async ({ food_id }) => json(foodOut(await nagram.getFood(food_id)))),
  );

  register(
    'find_food_by_barcode',
    {
      title: 'Find a food by barcode',
      description: 'Look up a packaged product by its EAN barcode (8, 12, 13 or 14 digits). Returns nothing when the database does not know it; then ask for the nutrition label and use create_own_food.',
      inputSchema: z.object({ barcode: z.string().regex(/^\d{8}(\d{4,6})?$/, 'A barcode is 8, 12, 13 or 14 digits.') }),
      annotations: READ,
    },
    guard('find_food_by_barcode', async ({ barcode }) => {
      const foods = await nagram.findByBarcode(barcode);
      return json(foods.length ? { results: foods.map(foodOut) } : { results: [], hint: 'Unknown barcode. Use create_own_food with the values from the label.' });
    }),
  );

  register(
    'list_my_foods',
    {
      title: 'List my foods',
      description:
        'The user\'s own food lists. Use it for "my favourite ..." / "my usual ..." before searching the whole database. ' +
        'source "favorites" (default) = foods marked as favourite; "recent" = what they logged most recently, with the quantity they used last time (last_logged_amount); ' +
        '"own" = foods they created themselves. Optionally filter by name (accents and case ignored; not available for "recent").',
      inputSchema: z.object({
        source: z.enum(['favorites', 'recent', 'own']).optional(),
        query: z.string().min(1).optional().describe('Part of the name.'),
        limit: z.number().int().min(1).max(50).optional().describe('Defaults to 20.'),
        offset: z.number().int().min(0).optional().describe('Skip this many (paging). Defaults to 0.'),
      }),
      annotations: READ,
    },
    guard('list_my_foods', async ({ source, query, limit, offset }) => {
      const src = source ?? 'favorites';
      const l = limit ?? 20;
      const o = offset ?? 0;
      const page = src === 'favorites' ? await nagram.listFavoriteFoods(query, l, o) : src === 'own' ? await nagram.listOwnFoods(query, l, o) : await nagram.listRecentFoods(l, o);
      return json({ source: src, results: page.items.map(foodOut), total: page.total, ...(src === 'recent' && query ? { note: 'The recent list cannot be filtered by name; use source "favorites" or search_food.' } : {}) });
    }),
  );

  register(
    'set_favorite_food',
    {
      title: 'Favourite or unfavourite a food',
      description: 'Mark (favorite: true) or unmark (false) a food as a favourite. Touches no diary entries.',
      inputSchema: z.object({ food_id: z.string().min(1), favorite: z.boolean() }),
      annotations: ADD_IDEMPOTENT,
    },
    guard('set_favorite_food', async ({ food_id, favorite }) => {
      await nagram.setFavoriteFood(food_id, favorite);
      return json({ ok: true, food_id, favorite });
    }),
  );

  const ownFoodShape = {
    name: z.string().min(1).max(120).describe('Name of the food or dish.'),
    unit: z.enum(['g', 'ml', 'piece']).describe('What the food is measured in. The nutrition below is per 100 g, per 100 ml or per 1 piece accordingly.'),
    kcal: z.number().min(0).max(2000).describe('Energy in kcal per 100 g / 100 ml / 1 piece. All figures are rounded to one decimal place (the site accepts no more), so more decimals are fine to pass.'),
    protein: z.number().min(0).max(1000).describe('Protein, grams.'),
    carbohydrates: z.number().min(0).max(1000).describe('Carbohydrates, grams.'),
    fat: z.number().min(0).max(1000).describe('Fat, grams.'),
    fiber: z.number().min(0).max(1000).optional().describe('Fibre, grams. Omit if unknown (stored as 0).'),
    sugars: z.number().min(0).max(1000).optional().describe('Sugars, grams. Omit if unknown.'),
    saturated_fat: z.number().min(0).max(1000).optional().describe('Saturated fat, grams. Omit if unknown.'),
    salt: z.number().min(0).max(1000).optional().describe('Salt, grams. Omit if unknown.'),
    portion_size: z.number().positive().optional().describe('A typical portion in the same unit, so later "one portion" can be logged.'),
  };

  register(
    'create_own_food',
    {
      title: 'Create my own food',
      description:
        'Add a food the database does not have (a restaurant dish, a homemade item, a product without a match) to the user\'s own foods, with nutrition per 100 g, 100 ml or 1 piece. ' +
        'It is stored on the site for this account only and can be found later with list_my_foods (source "own") and logged with log_food. ' +
        'An own food with the same name and the same figures is reused instead of duplicated. If the food exists in the database, use search_food and log_food instead.',
      inputSchema: z.object(ownFoodShape),
      annotations: ADD_IDEMPOTENT,
    },
    guard('create_own_food', async input => {
      const { food, reused } = await nagram.createOwnFood({ ...input, name: input.name });
      return json({ ...foodOut(food), reused_existing: reused });
    }),
  );

  // =============================================================== logging

  register(
    'log_food',
    {
      title: 'Log a food',
      description:
        'Write one eating record into the diary. Call search_food (or list_my_foods) first for the food_id. ' +
        'Quantity: give amount together with unit exactly as the food is measured (g, ml or piece — "3 eggs" is amount 3, unit piece), or serving with count for a named serving the food lists ("2 slices" is serving slice, count 2), or portions of its default portion. ' +
        'The diary keeps only the resulting quantity in g, ml or piece. ' +
        'A unit that does not match the food is refused instead of logged wrongly. The meal slot is created when the day has none yet. ' +
        'Drinks also get a water log, as in the app. Confirm with the user first if the food, quantity or meal is ambiguous.',
      inputSchema: z.object({
        food_id: z.string().min(1).describe('The food id from search_food or list_my_foods.'),
        meal_type: mealType(),
        amount: z.number().positive().optional().describe('Quantity in the food\'s own unit. Give it together with unit.'),
        unit: z.enum(['g', 'ml', 'piece']).optional().describe('The unit of amount; must match the food\'s unit.'),
        portions: z.number().positive().optional().describe('Number of default portions, instead of amount.'),
        serving: servingInput(),
        count: countInput(),
        date: isoDate().optional().describe(dateDescription),
      }),
      annotations: ADD,
    },
    guard('log_food', async ({ food_id, meal_type, amount, unit, portions, serving, count, date }) => {
      const r = await nagram.logFood({ foodId: food_id, mealType: meal_type, amount, unit, portions, serving, count, date: day(date) });
      return json({ logged: entryOut(r.entry), date: r.date, meal_type: r.meal_type, meal_id: r.meal_id, created_meal: r.created_meal || undefined, warnings: r.warnings.length ? r.warnings : undefined });
    }),
  );

  register(
    'log_custom_food',
    {
      title: 'Log a food I describe myself',
      description:
        'Create an own food from the given nutrition and log it in one step. Use it for a dish with no match in the database (restaurant meal, homemade dish, a label value). ' +
        'For a whole dish give the nutrition of ONE piece (unit "piece") and amount 1; for a labelled product give the values per 100 g/ml and the amount in g/ml. ' +
        'The food stays among the user\'s own foods (an identical one is reused). If the food exists in the database, use search_food and log_food.',
      inputSchema: z.object({
        ...ownFoodShape,
        meal_type: mealType(),
        amount: z.number().positive().optional().describe('Quantity eaten in `unit`. Defaults to 1 when unit is "piece"; required otherwise.'),
        date: isoDate().optional().describe(dateDescription),
      }),
      annotations: ADD,
    },
    guard('log_custom_food', async ({ meal_type, amount, date, ...food }) => {
      const qty = amount ?? (food.unit === 'piece' ? 1 : undefined);
      if (qty === undefined) throw new NagramError(`Say how much was eaten: amount in ${food.unit}.`);
      const { food: created, reused } = await nagram.createOwnFood(food);
      const r = await nagram.logFood({ foodId: created.food_id, mealType: meal_type, amount: qty, unit: food.unit, date: day(date) });
      return json({ logged: entryOut(r.entry), food_id: created.food_id, reused_existing_food: reused, date: r.date, meal_type: r.meal_type, warnings: r.warnings.length ? r.warnings : undefined });
    }),
  );

  register(
    'log_recipe',
    {
      title: 'Log a recipe',
      description:
        'Log a recipe (from the NaGram catalogue, or one of the user\'s own: list_my_recipes) as portions OR as grams of the finished dish, not both. Get the recipe from search_recipes (its recipe_id or slug). ' +
        'Nutrition per portion is in the search result; logging N portions multiplies it by N. ' +
        'With grams (what the scale says of the cooked dish, e.g. 220 for 220 g of homemade pizza) the amount is converted to portions with the weight of one portion of the finished dish: ' +
        'the weight set on the recipe, else one estimated from its ingredients (get_recipe shows which, and the nutrition per 100 g). The site records portions (4 decimals) and keeps the grams as the line\'s label, so get_day shows both. ' +
        'A recipe with no known weight is refused for grams: log portions or set finished_weight_g on an own recipe.',
      inputSchema: z.object({
        recipe: z.string().min(1).describe('recipe_id or slug from search_recipes or list_my_recipes.'),
        portions: z.number().positive().optional().describe('Number of portions eaten (0.5 = half). Give this or grams.'),
        grams: z.number().positive().max(50000).optional().describe('Grams of the finished (cooked) dish eaten. Give this or portions.'),
        meal_type: mealType(),
        date: isoDate().optional().describe(dateDescription),
      }),
      annotations: ADD,
    },
    guard('log_recipe', async ({ recipe, portions, grams, meal_type, date }) => {
      const r = await nagram.logRecipe({ recipe, portions, grams, mealType: meal_type, date: day(date) });
      return json({ logged: entryOut(r.entry), date: r.date, meal_type: r.meal_type, meal_id: r.meal_id, created_meal: r.created_meal || undefined, warnings: r.warnings.length ? r.warnings : undefined });
    }),
  );

  register(
    'list_my_meals',
    {
      title: 'List my saved meals',
      description: 'The user\'s saved meals ("moje jídla": a named combination of foods saved in the app) with their totals. Log one with log_my_meal.',
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).optional().describe('Defaults to 20.'),
        offset: z.number().int().min(0).optional(),
      }),
      annotations: READ,
    },
    guard('list_my_meals', async ({ limit, offset }) => {
      const page = await nagram.listSavedMeals(limit ?? 20, offset ?? 0);
      return json({ results: page.items.map(m => ({ meal_id: m.meal_id, name: m.name, usual_meal_type: m.meal_type, totals: m.totals, entries: m.entries.map(e => `${e.name} ${e.amount ?? '?'} ${e.unit}`) })), total: page.total });
    }),
  );

  register(
    'log_my_meal',
    {
      title: 'Log a saved meal',
      description: 'Write a saved meal (from list_my_meals) into a day as a new meal block under the chosen slot. Not idempotent: a second call adds it again.',
      inputSchema: z.object({ meal_id: z.string().min(1), meal_type: mealType(), date: isoDate().optional().describe(dateDescription) }),
      annotations: ADD,
    },
    guard('log_my_meal', async ({ meal_id, meal_type, date }) => {
      const r = await nagram.logSavedMeal({ mealId: meal_id, mealType: meal_type, date: day(date) });
      return json({ logged: r.entries.map(entryOut), meal_id: r.meal_id, warnings: r.warnings.length ? r.warnings : undefined });
    }),
  );

  const savedMealOut = (m: { meal_id: string; name: string | null; meal_type: string; totals: Nutrients; entries: DiaryEntry[] }) => ({
    meal_id: m.meal_id,
    name: m.name,
    usual_meal_type: m.meal_type,
    totals: m.totals,
    entries: m.entries.map(e => `${e.name} ${e.amount ?? '?'} ${e.unit}`),
  });

  register(
    'create_my_meal',
    {
      title: 'Create a saved meal (own recipe)',
      description:
        'Create a saved meal ("moje jídla") from a list of foods — the closest thing to the user\'s own recipe: it keeps the foods with their amounts, the totals, and a free-text description (put the preparation steps there). ' +
        'It has no preparation method of its own beyond the free text; for a full recipe with steps use create_my_recipe. Later it is logged in one go with log_my_meal. Every food needs a food_id (search_food / list_my_foods; create_own_food for what the database lacks) and a quantity, exactly like log_food: amount with unit as the food is measured, portions, or serving with count. ' +
        'Everything is checked before anything is written. Nothing is logged in the diary. Creating the same name twice makes two saved meals; remove one with delete_my_meal.',
      inputSchema: z.object({
        name: z.string().min(1).max(120).describe('Name of the meal / recipe.'),
        meal_type: mealType().describe('The slot it is usually eaten in (it is only a label of the saved meal).'),
        items: z
          .array(
            z.object({
              food_id: z.string().min(1),
              amount: z.number().positive().optional().describe('Quantity in the food\'s own unit. Give it together with unit.'),
              unit: z.enum(['g', 'ml', 'piece']).optional().describe('Must match the food\'s unit.'),
              portions: z.number().positive().optional().describe('Number of default portions, instead of amount.'),
              serving: servingInput(),
              count: countInput(),
            }),
          )
          .min(1)
          .max(30),
        description: z.string().max(4000).optional().describe('Free text: a note, or the preparation steps.'),
      }),
      annotations: ADD,
    },
    guard('create_my_meal', async ({ name, meal_type, items, description }) => {
      const saved = await nagram.createSavedMeal({
        name,
        description,
        mealType: meal_type,
        items: items.map(i => ({ foodId: i.food_id, amount: i.amount, unit: i.unit, portions: i.portions, serving: i.serving, count: i.count })),
      });
      return json({ created: savedMealOut(saved) });
    }),
  );

  register(
    'save_meal_from_diary',
    {
      title: 'Save a diary meal as a saved meal',
      description:
        'Save one meal that is already in the diary (for example today\'s lunch) under a name in "moje jídla", so it can be logged again with log_my_meal. The diary meal stays as it is. ' +
        'Not idempotent: a second call saves a second copy.',
      inputSchema: z.object({
        meal_type: mealType().describe('Which meal of the day to save.'),
        name: z.string().min(1).max(120),
        description: z.string().max(4000).optional().describe('Free text: a note, or the preparation steps.'),
        date: isoDate().optional().describe(dateDescription),
      }),
      annotations: ADD,
    },
    guard('save_meal_from_diary', async ({ meal_type, name, description, date }) => {
      const saved = await nagram.saveMealFromDiary({ date: day(date), mealType: meal_type, name, description });
      return json({ created: savedMealOut(saved) });
    }),
  );

  register(
    'delete_my_meal',
    {
      title: 'Delete a saved meal',
      description: 'Delete one saved meal (meal_id from list_my_meals). Only saved meals are accepted, never a meal of a diary day, and lines already logged from it stay in the diary. Confirm with the user first.',
      inputSchema: z.object({ meal_id: z.string().min(1) }),
      annotations: OVERWRITE,
    },
    guard('delete_my_meal', async ({ meal_id }) => {
      const r = await nagram.deleteSavedMeal(meal_id);
      return json({ deleted: { meal_id, name: r.name } });
    }),
  );

  register(
    'reorder_my_meals',
    {
      title: 'Reorder my saved meals',
      description: 'Set the order of the saved meals ("moje jídla") as list_my_meals shows them: meal_ids in the order wanted, first one first. Saved meals left out follow after them in their present order. Only saved meals are accepted. Nothing is deleted.',
      inputSchema: z.object({ meal_ids: z.array(z.string().min(1)).min(1).max(100).describe('Saved meal ids from list_my_meals, in the new order.') }),
      annotations: OVERWRITE,
    },
    guard('reorder_my_meals', async ({ meal_ids }) => {
      const ordered = await nagram.reorderSavedMeals(meal_ids);
      return json({ order: ordered.map((m, i) => ({ position: i + 1, meal_id: m.meal_id, name: m.name })) });
    }),
  );

  // Strict: a "portions" here would otherwise be dropped silently and a different quantity saved.
  const recipeIngredientSchema = z
    .strictObject({
      food_id: z.string().min(1),
      amount: z.number().positive().optional().describe('Quantity for the WHOLE recipe, in the food\'s own unit (give unit too). Give this or serving.'),
      unit: z.enum(['g', 'ml', 'piece']).optional().describe('Must match the food\'s unit (search_food says which).'),
      serving: servingInput(),
      count: countInput(),
    })
    .refine(i => i.serving !== undefined || (i.amount !== undefined && i.unit !== undefined), 'Give amount together with unit, or serving (with count).');
  const recipeOptions = {
    difficulty: z.enum(['Easy', 'Medium', 'Difficult']).optional(),
    cooking_type: z.enum(['Warm', 'Cold']).optional().describe('Warm = za tepla, Cold = za studena.'),
    meal_types: z.array(mealType()).max(6).optional().describe('Which meals it suits.'),
    resting_minutes: z.number().int().min(1).max(10_080).optional().describe('Resting / waiting time in minutes, if any.'),
    no_side_dish: z.boolean().optional().describe('True when it is a complete meal that needs no side dish.'),
  };
  const recipeOpts = (o: { difficulty?: 'Easy' | 'Medium' | 'Difficult'; cooking_type?: 'Warm' | 'Cold'; meal_types?: MealType[]; resting_minutes?: number; no_side_dish?: boolean }) => ({
    difficulty: o.difficulty,
    cookingType: o.cooking_type,
    mealTypes: o.meal_types,
    restingMinutes: o.resting_minutes,
    noSideDish: o.no_side_dish,
  });
  const finishedWeight = z
    .number()
    .positive()
    .max(50000)
    .optional()
    .describe('Weight in grams of the WHOLE dish after cooking (put it on the scale). It lets log_recipe take grams exactly; without it the weight is only estimated from the ingredients. When quantities change and it is left out, the whole dish keeps its weight.');
  const myRecipeOut = async (r: Awaited<ReturnType<NagramClient['getRecipe']>>) => ({ ...recipeOut(r, await nagram.weightOf(r)), diet_types: r.diet_types, ingredients: r.ingredients.map(i => ({ name: i.name, amount_per_portion: i.amount, unit: i.unit, nutrients: i.nutrients })), steps: r.steps });

  register(
    'list_my_recipes',
    {
      title: 'List my own recipes',
      description:
        'The recipes the user created themselves ("Mnou vytvořené"), newest first, with nutrition per portion and the weight of the finished dish (grams per portion, total grams, nutrition per 100 g; ' +
        'the weight set on the recipe, else estimated from its ingredients). Log one with log_recipe (portions or grams), read it with get_recipe. The public catalogue is search_recipes. ' +
        'Estimating needs one extra request per recipe without a set weight; include_weight: false skips that for a quick list.',
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).optional().describe('Defaults to 20.'),
        offset: z.number().int().min(0).optional(),
        include_weight: z.boolean().optional().describe('Work out the weight of recipes that have none set (slower). Default true.'),
      }),
      annotations: READ,
    },
    guard('list_my_recipes', async ({ limit, offset, include_weight }) => {
      const page = await nagram.listMyRecipes(limit ?? 20, offset ?? 0);
      const withWeight = include_weight !== false;
      const results = await Promise.all(page.items.map(async r => (withWeight ? recipeOut(r, await nagram.weightOf(r)) : recipeOut(r))));
      return json({ results, total: page.total });
    }),
  );

  register(
    'create_my_recipe',
    {
      title: 'Create my own recipe',
      description:
        'Create a recipe of the user\'s own ("Vytvořit recept"): name, portions, time, ingredients and cooking steps. Ingredients are foods (food_id from search_food / list_my_foods; create_own_food for what is missing) with the quantity for the WHOLE recipe in each food\'s own unit; ' +
        'the site stores and reports it per portion. The recipe is usable at once (log it with log_recipe) and visible to this account only (status Pending). Everything is checked before anything is written. ' +
        'Calling it twice makes two recipes; fix one with update_my_recipe or remove it with delete_my_recipe.',
      inputSchema: z.object({
        name: z.string().min(1).max(120),
        portions: z.number().int().min(1).max(100).describe('How many portions the ingredient quantities make.'),
        time_minutes: z.number().int().min(1).max(1440).describe('Preparation time in minutes.'),
        ingredients: z.array(recipeIngredientSchema).min(1).max(40),
        steps: z.array(z.string().min(1).max(2000)).min(1).max(40).describe('The cooking steps in order, one string each (no numbering needed).'),
        finished_weight_g: finishedWeight,
        ...recipeOptions,
      }),
      annotations: ADD,
    },
    guard('create_my_recipe', async ({ name, portions, time_minutes, ingredients, steps, finished_weight_g, ...opts }) => {
      const r = await nagram.createRecipe({
        name,
        portions,
        timeMinutes: time_minutes,
        ingredients: ingredients.map(i => ({ foodId: i.food_id, amount: i.amount, unit: i.unit, serving: i.serving, count: i.count })),
        steps,
        finishedWeightGrams: finished_weight_g,
        ...recipeOpts(opts),
      });
      return json({ created: await myRecipeOut(r) });
    }),
  );

  register(
    'update_my_recipe',
    {
      title: 'Change my own recipe',
      description:
        'Change a recipe the user created (recipe_id or slug from list_my_recipes; catalogue recipes cannot be changed). Name, time_minutes, steps and the options change on their own; ' +
        'ingredients and portions go together (the quantities are for the whole recipe), or neither. Only what is given changes (finished_weight_g: null removes the weight). Lines already logged from the recipe keep their values. ' +
        'If the recipe is already in the diary, the site saves the change as a NEW recipe (new recipe_id and slug, shown in the answer; use those from then on) and the old version stays behind the diary lines.',
      inputSchema: z.object({
        recipe: z.string().min(1).describe('recipe_id or slug of your own recipe.'),
        name: z.string().min(1).max(120).optional(),
        time_minutes: z.number().int().min(1).max(1440).optional(),
        portions: z.number().int().min(1).max(100).optional().describe('Only together with ingredients.'),
        ingredients: z.array(recipeIngredientSchema).min(1).max(40).optional().describe('The full new ingredient list with quantities for the whole recipe. Only together with portions.'),
        steps: z.array(z.string().min(1).max(2000)).min(1).max(40).optional().describe('The full new list of steps.'),
        finished_weight_g: finishedWeight.nullable(),
        ...recipeOptions,
      }),
      annotations: OVERWRITE,
    },
    guard('update_my_recipe', async ({ recipe, name, time_minutes, portions, ingredients, steps, finished_weight_g, ...opts }) => {
      const r = await nagram.updateRecipe(recipe, {
        name,
        timeMinutes: time_minutes,
        portions,
        ingredients: ingredients?.map(i => ({ foodId: i.food_id, amount: i.amount, unit: i.unit, serving: i.serving, count: i.count })),
        steps,
        finishedWeightGrams: finished_weight_g,
        ...recipeOpts(opts),
      });
      return json({ updated: await myRecipeOut(r) });
    }),
  );

  register(
    'delete_my_recipe',
    {
      title: 'Delete my own recipe',
      description: 'Delete a recipe the user created (recipe_id or slug from list_my_recipes). Catalogue recipes are refused. Lines already logged from it stay in the diary. Confirm with the user first.',
      inputSchema: z.object({ recipe: z.string().min(1) }),
      annotations: OVERWRITE,
    },
    guard('delete_my_recipe', async ({ recipe }) => {
      const r = await nagram.deleteRecipe(recipe);
      return json({ deleted: { name: r.name } });
    }),
  );

  // =============================================================== reading the diary

  register(
    'get_day',
    {
      title: 'Get one day of the diary',
      description:
        'Everything about one day: the meals with each logged line (entry_id, quantity, nutrients), totals against the day\'s goals, remaining amounts, water drunk, activities, note and weight. ' +
        'Use it for "what did I eat", "how much protein do I have left today" and before changing or deleting anything (entry_id comes from here). ' +
        'A day with nothing logged returns an empty list, with the default goals new days start from (goals_source says whether the goals are the day\'s own or the defaults).',
      inputSchema: z.object({ date: isoDate().optional().describe(dateDescription) }),
      annotations: READ,
    },
    guard('get_day', async ({ date }) => {
      const { day: d, goals_source } = await nagram.getDayWithGoals(day(date));
      return json({ ...dayOut(d), goals_source, reading_guide: READING_GUIDE });
    }),
  );

  register(
    'get_diary_range',
    {
      title: 'Get several days',
      description:
        `The same as get_day for a range of days (at most ${MAX_RANGE_DAYS}, both ends included). Each day is reported as filled, empty or failed to load. ` +
        'detail "brief" lists each line as a short string and is enough for an overview; "full" (default) carries entry ids and nutrients.',
      inputSchema: z.object({
        from: isoDate(),
        to: isoDate().optional().describe('Last day. Defaults to today.'),
        detail: z.enum(['brief', 'full']).optional(),
      }),
      annotations: READ,
    },
    guard('get_diary_range', async ({ from, to, detail }) => {
      const outcomes = await nagram.getDays(assertCalendarDate(from), day(to), MAX_RANGE_DAYS);
      return json({
        days: outcomes.map(o => (o.status === 'filled' ? { ...dayOut(o.day, detail ?? 'full'), status: 'filled' } : o.status === 'empty' ? { date: o.date, status: 'empty' } : { date: o.date, status: 'error', error: o.error })),
        reading_guide: READING_GUIDE,
      });
    }),
  );

  register(
    'get_nutrient_ranking',
    {
      title: 'Top sources of a nutrient',
      description:
        `Rank foods by how much of one nutrient they contributed over a range (at most ${MAX_RANKING_DAYS} days): "where does my protein come from", "what gave me the most sugar this week". ` +
        'Sums are exact (done here, not estimated). A food with unknown_lines > 0 has lines where the nutrient is unknown, so its figure is a minimum.',
      inputSchema: z.object({
        from: isoDate(),
        to: isoDate().optional().describe('Last day. Defaults to today.'),
        nutrient: nutrientEnum.describe(`One of: ${NUTRIENT_KEYS.join(', ')}.`),
        limit: z.number().int().min(1).max(30).optional().describe('How many foods to list. Defaults to 10.'),
      }),
      annotations: READ,
    },
    guard('get_nutrient_ranking', async ({ from, to, nutrient, limit }) => {
      const outcomes = await nagram.getDays(assertCalendarDate(from), day(to), MAX_RANKING_DAYS);
      return json(rankNutrient(outcomes, nutrient, limit ?? 10));
    }),
  );

  register(
    'get_stats_range',
    {
      title: 'Daily totals over weeks',
      description:
        `The site's own daily totals (energy, macros, water) for up to ${MAX_STATS_DAYS} days up to and including "to", plus averages over days that had food logged (today is left out of the averages, it is still being filled). ` +
        'One cheap request, so prefer it over get_diary_range for trends ("how was my last month"). Days with nothing logged are absent, not zero. Needs NaGram Premium.',
      inputSchema: z.object({
        days: z.number().int().min(1).max(MAX_STATS_DAYS).optional().describe('How many days back. Defaults to 7.'),
        to: isoDate().optional().describe('Last day. Defaults to today.'),
      }),
      annotations: READ,
    },
    guard('get_stats_range', async ({ days, to }) => {
      const end = day(to);
      const stats = await nagram.getStats(days ?? 7, end);
      return json({ to: end, summary: summarizeStats(stats.days, todayPrague()), days: stats.days.map(d => ({ date: d.date, ...d.nutrients, water_l: d.water_l })), weights: stats.weights });
    }),
  );

  register(
    'get_body_history',
    {
      title: 'Weight and body measurements',
      description:
        `Recorded body measurements (weight, muscle mass, body fat %, waist, hips, chest, thigh, arm) between two days, at most ${MAX_BODY_DAYS} days. Defaults to the last 90 days. ` +
        'When the scale stands still but the waist goes down, fat is being lost even if the weight does not show it.',
      inputSchema: z.object({ from: isoDate().optional(), to: isoDate().optional().describe('Defaults to today.') }),
      annotations: READ,
    },
    guard('get_body_history', async ({ from, to }) => {
      const end = day(to);
      const records = await nagram.getBodyRecords(from ? assertCalendarDate(from) : shiftDate(end, -89), end);
      const weights = records.filter(r => r.weight !== null);
      const first = weights[0];
      const last = weights[weights.length - 1];
      return json({
        records,
        weight_change_kg: first && last && first !== last ? Math.round(((last.weight ?? 0) - (first.weight ?? 0)) * 10) / 10 : null,
        units: { weight: 'kg', muscle_mass: 'kg', body_fat: '%', waist: 'cm', hips: 'cm', chest: 'cm', thigh: 'cm', arm: 'cm' },
      });
    }),
  );

  register(
    'export_diary_csv',
    {
      title: 'Export the diary as CSV',
      description: `Every logged line over up to ${MAX_EXPORT_DAYS} days as CSV (dot as decimal separator, unknown value = empty cell), ready to paste into a spreadsheet.`,
      inputSchema: z.object({ from: isoDate(), to: isoDate().optional().describe('Last day. Defaults to today.') }),
      annotations: READ,
    },
    guard('export_diary_csv', async ({ from, to }) => {
      const outcomes = await nagram.getDays(assertCalendarDate(from), day(to), MAX_EXPORT_DAYS);
      const { csv, rows } = entriesToCsv(outcomes);
      const failed = outcomes.filter(o => o.status === 'error').map(o => o.date);
      return json({ rows, csv, failed_days: failed.length ? failed : undefined });
    }),
  );

  // =============================================================== changing the diary

  register(
    'update_diary_entry',
    {
      title: 'Change or move a diary entry',
      description:
        'Change the quantity of one logged line (amount with its unit, portions, or serving with count) and/or move it to another meal of the same day (meal_type). The entry_id comes from get_day. ' +
        'A drink\'s water log follows the new quantity. For a recipe line the quantity is the number of portions (portions, or amount), or grams of the finished dish (grams); a line written in grams stays in grams.',
      inputSchema: z.object({
        entry_id: z.string().min(1),
        date: isoDate().optional().describe('The day the entry is on. ' + dateDescription),
        amount: z.number().positive().optional().describe('New quantity in the food\'s unit (give unit too), or portions for a recipe line.'),
        unit: z.enum(['g', 'ml', 'piece']).optional(),
        portions: z.number().positive().optional().describe('New number of default portions.'),
        serving: servingInput(),
        count: countInput(),
        grams: z.number().positive().max(50000).optional().describe('Recipe lines: the new quantity as grams of the finished dish (converted to portions like log_recipe does). For a food line use amount with unit "g".'),
        meal_type: mealType().optional().describe('Move the line to this meal of the same day.'),
      }),
      annotations: OVERWRITE,
    },
    guard('update_diary_entry', async ({ entry_id, date, amount, unit, portions, serving, count, grams, meal_type }) => {
      const r = await nagram.updateEntry({ date: day(date), entryId: entry_id, amount, unit, portions, serving, count, grams, mealType: meal_type });
      return json({ updated: entryOut(r.entry), moved_to: r.moved_to ?? undefined, warnings: r.warnings.length ? r.warnings : undefined });
    }),
  );

  register(
    'delete_diary_entry',
    {
      title: 'Delete a diary entry',
      description: 'Delete one logged line (entry_id from get_day) together with its water log, and the meal slot if it was the last line. It re-reads the day to confirm the line is gone.',
      inputSchema: z.object({ entry_id: z.string().min(1), date: isoDate().optional().describe('The day the entry is on. ' + dateDescription) }),
      annotations: OVERWRITE,
    },
    guard('delete_diary_entry', async ({ entry_id, date }) => {
      const r = await nagram.deleteEntry(day(date), entry_id);
      return json({ deleted: entryOut(r.deleted), remaining_entries_that_day: r.remaining_entries, warnings: r.warnings.length ? r.warnings : undefined });
    }),
  );

  register(
    'copy_meal',
    {
      title: 'Copy a meal to another day',
      description:
        'Copy a whole meal (for example yesterday\'s lunch) onto another day, optionally into a different slot. By default the copy is added as an extra meal block; with replace: true it overwrites the target day\'s meal of that slot. ' +
        'Not idempotent: calling twice adds twice (unless replacing).',
      inputSchema: z.object({
        date: isoDate().describe('The day to copy from.'),
        meal_type: mealType().describe('The meal to copy.'),
        to_date: isoDate().describe('The day to copy onto.'),
        to_meal_type: mealType().optional().describe('Target slot. Defaults to the same slot.'),
        replace: z.boolean().optional().describe('Overwrite the target day\'s meal of that slot instead of adding a block. Default false.'),
      }),
      annotations: DESTRUCTIVE,
    },
    guard('copy_meal', async ({ date, meal_type, to_date, to_meal_type, replace }) => {
      const r = await nagram.copyMeal({ date, mealType: meal_type, toDate: to_date, toMealType: to_meal_type ?? meal_type, replace: replace ?? false });
      return json({ copied: r.entries.map(entryOut), to_date, replaced_existing: r.replaced || undefined, warnings: r.warnings.length ? r.warnings : undefined });
    }),
  );

  register(
    'copy_day',
    {
      title: 'Copy a whole day',
      description:
        'Copy every meal of one day onto another. WARNING: the site REPLACES the meals of the target day, deleting the lines that are already there (its note and plain water logs stay), so a target that has entries is refused unless replace: true — ' +
        'ask the user before setting it. For adding to a day that already has entries, use copy_meal. Activities and notes are not copied.',
      inputSchema: z.object({ date: isoDate().describe('The day to copy from.'), to_date: isoDate().describe('The day to copy onto.'), replace: z.boolean().optional().describe('Allow overwriting a target day that already has entries. Default false.') }),
      annotations: DESTRUCTIVE,
    },
    guard('copy_day', async ({ date, to_date, replace }) => json(await nagram.copyDay({ date, toDate: to_date, replace: replace ?? false }))),
  );

  register(
    'delete_day',
    {
      title: 'Delete a whole day',
      description: 'Delete a day with everything in it (all meals, the note, water logs). Irreversible: confirm with the user first, and consider get_day to show what will go. A day with activities synced from a watch or phone may be refused by the site; then delete its entries one by one.',
      inputSchema: z.object({ date: isoDate() }),
      annotations: OVERWRITE,
    },
    guard('delete_day', async ({ date }) => {
      const r = await nagram.deleteDay(date);
      return json({ date, removed_entries: r.removed_entries, removed_water_logs: r.removed_water_logs });
    }),
  );

  register(
    'set_day_note',
    {
      title: 'Set the note of a day',
      description: 'Set the note of a whole day, replacing the previous one. An empty string clears it.',
      inputSchema: z.object({ note: z.string().max(2000), date: isoDate().optional().describe(dateDescription) }),
      annotations: OVERWRITE,
    },
    guard('set_day_note', async ({ note, date }) => {
      const d = day(date);
      await nagram.setNote(d, note);
      return json({ ok: true, date: d, note });
    }),
  );

  // =============================================================== water

  register(
    'log_water',
    {
      title: 'Log water',
      description:
        'Record something drunk that is not a food entry (a glass of water). Drinks logged with log_food already count towards the day\'s water, so do not log those twice.',
      inputSchema: z.object({
        amount_ml: z.number().positive().max(5000).describe('Millilitres.'),
        name: z.string().max(80).optional().describe('What it was. Defaults to "Voda".'),
        date: isoDate().optional().describe(dateDescription),
      }),
      annotations: ADD,
    },
    guard('log_water', async ({ amount_ml, name, date }) => {
      const log = await nagram.logWater({ date: day(date), amountMl: amount_ml, name });
      return json({ logged: { water_log_id: log.water_log_id, name: log.name, amount_ml: log.amount_ml } });
    }),
  );

  register(
    'delete_water_log',
    {
      title: 'Delete a water log',
      description: 'Delete a water log made with log_water (water_log_id from get_day). A log that mirrors a drink line is refused: delete that line instead.',
      inputSchema: z.object({ water_log_id: z.string().min(1), date: isoDate().optional().describe('The day it is on. ' + dateDescription) }),
      annotations: OVERWRITE,
    },
    guard('delete_water_log', async ({ water_log_id, date }) => {
      await nagram.deleteWaterLog(day(date), water_log_id);
      return json({ ok: true, water_log_id });
    }),
  );

  register(
    'set_water_goal',
    {
      title: 'Set the drinking goal',
      description: 'Set the daily drinking goal in millilitres (250–10000). It applies to every day.',
      inputSchema: z.object({ ml: z.number().int().min(250).max(10_000) }),
      annotations: OVERWRITE,
    },
    guard('set_water_goal', async ({ ml }) => {
      await nagram.setWaterGoal(ml);
      return json({ ok: true, water_goal_ml: ml });
    }),
  );

  // =============================================================== body and goals

  register(
    'log_body_measurements',
    {
      title: 'Record weight and body measurements',
      description:
        'Record weight (kg) and/or other measurements for a day: muscle_mass (kg), body_fat (%), waist, hips, chest, thigh, arm (cm). The site keeps one record per day; only the values given change, the others stay.',
      inputSchema: z.object({
        date: isoDate().optional().describe(dateDescription),
        weight: z.number().positive().max(500).optional(),
        muscle_mass: z.number().positive().max(300).optional(),
        body_fat: z.number().positive().max(100).optional(),
        waist: z.number().positive().max(400).optional(),
        hips: z.number().positive().max(400).optional(),
        chest: z.number().positive().max(400).optional(),
        thigh: z.number().positive().max(300).optional(),
        arm: z.number().positive().max(200).optional(),
      }),
      annotations: OVERWRITE,
    },
    guard('log_body_measurements', async ({ date, ...values }) => json({ saved: await nagram.saveBody(day(date), values) })),
  );

  register(
    'get_goals',
    {
      title: 'Get my goals',
      description:
        'The goals the diary applies on a day (energy, protein, carbohydrates, fat, fibre, sugars, saturated fat, salt), the default goals new days start from, the goal type and activity level, and the plan. ' +
        'Read this before suggesting or changing goals.',
      inputSchema: z.object({ date: isoDate().optional().describe(dateDescription) }),
      annotations: READ,
    },
    guard('get_goals', async ({ date }) => {
      const d = day(date);
      const profile = await nagram.getProfileGoals();
      const dayData = await nagram.getDay(d);
      const g = dayData.goals ?? profile.default_goals;
      const macroEnergy = g ? ((g.protein ?? 0) + (g.carbohydrates ?? 0)) * 4 + (g.fat ?? 0) * 9 : null;
      return json({
        date: d,
        goals_for_day: g,
        goals_source: dayData.goals ? 'day' : 'default',
        default_goals: profile.default_goals,
        goal: profile.goal,
        activity_multiplier: profile.activity_multiplier,
        water_goal_ml: dayData.water_goal_ml,
        plan: profile.plan,
        warnings: g && g.kcal !== null && macroEnergy !== null && Math.abs(macroEnergy - g.kcal) > 100 ? [`Protein, carbohydrate and fat add up to about ${Math.round(macroEnergy)} kcal, not the ${g.kcal} kcal energy goal.`] : undefined,
      });
    }),
  );

  register(
    'update_goals',
    {
      title: 'Change goals',
      description:
        'Change nutrient goals the way the app\'s goal form does: for one day, or from that day on (future_days). When the day is today, the account\'s default goals (what new days start from) change too. ' +
        'Give only what changes: kcal (or kilojoules) and/or protein, carbohydrates, fat, fiber, sugars, saturated_fat, salt in grams. The result shows before and after. ' +
        'Explain the proposed numbers to the user and call this only after they agree. Do not propose an energy goal below 1200 kcal.',
      inputSchema: z.object({
        date: isoDate().optional().describe(dateDescription),
        future_days: z.boolean().optional().describe('Also change every later day that already exists. Default false.'),
        kcal: z.number().int().min(800).max(6000).optional(),
        kilojoules: z.number().int().min(3300).max(25_000).optional(),
        protein: z.number().min(0).max(600).optional(),
        carbohydrates: z.number().min(0).max(1000).optional(),
        fat: z.number().min(0).max(500).optional(),
        fiber: z.number().min(0).max(200).optional(),
        sugars: z.number().min(0).max(500).optional(),
        saturated_fat: z.number().min(0).max(200).optional(),
        salt: z.number().min(0).max(50).optional(),
      }),
      annotations: OVERWRITE,
    },
    guard('update_goals', async ({ date, future_days, ...values }) => json(await nagram.updateGoals({ date: day(date), values, futureDays: future_days ?? false }))),
  );

  // =============================================================== recipes

  const foodIds = (what: string) => z.array(z.string().min(1)).max(20).optional().describe(`Food ids (search_food). ${what}`);
  /** The filter of the site's recipe page. Every field is optional; what is left out narrows nothing. */
  const filterShape = {
    diet: z.enum(DIET_TYPES).optional().describe('Diet the recipe suits, e.g. "Gluten free", "Diabetic", "Lactose intolerant". Default "Without restrictions".'),
    dietary_preference: z.enum(DIETARY_PREFERENCES).optional().describe('"Vegetarian", "Vegan", "Pescetarian"; "All" (default) means no restriction.'),
    dietary_goal: z.enum(DIETARY_GOALS).optional().describe('Recipes marked for a goal: "Weight loss", "Weight gain", "Eat healthy" (= weight loss); "Weight maintain" (default) means none.'),
    meal_types: z.array(z.enum(RECIPE_MEAL_TYPES)).max(7).optional().describe('Which meals it suits (any of them).'),
    cooking_type: z.array(z.enum(COOKING_TYPES)).max(2).optional().describe('Warm = za tepla, Cold = za studena.'),
    difficulty: z.array(z.enum(DIFFICULTIES)).max(3).optional(),
    time_min: z.number().int().min(0).max(1440).optional().describe('Preparation time, at least this many minutes.'),
    time_max: z.number().int().min(0).max(1440).optional().describe('Preparation time, at most this many minutes.'),
    kcal_min: z.number().min(0).max(5000).optional().describe('At least this many kcal PER PORTION.'),
    kcal_max: z.number().min(0).max(5000).optional().describe('At most this many kcal PER PORTION.'),
    order_by: z.enum(Object.keys(ORDER_FIELDS) as [keyof typeof ORDER_FIELDS, ...Array<keyof typeof ORDER_FIELDS>]).optional().describe('Order the results by this: newest, calories, protein, carbohydrates, fat, sugars, salt, fiber or time.'),
    order_direction: z.enum(['asc', 'desc']).optional().describe('"desc" = highest first (for "most protein"). Default "asc" (lowest first, e.g. quickest), except for newest, which defaults to "desc".'),
  };
  const foodFilterShape = {
    must_ingredients: foodIds('Only recipes that contain these foods.'),
    pantry_ingredients: foodIds('The foods the user has at home (the site\'s "what I have at home" filter).'),
    exclude_ingredients: foodIds('Leave out recipes that contain any of these foods.'),
  };

  register(
    'search_recipes',
    {
      title: 'Search recipes',
      description:
        'Search the public NaGram recipe catalogue by name (Czech; accents ignored), by the site\'s own filters, or both. Each result carries nutrition per ONE portion, time and difficulty — useful for "find a dinner under 500 kcal with 35 g of protein": ' +
        'meal_types ["Dinner"], kcal_max 500, order_by "protein", order_direction "desc". Give a query or at least one filter; saved_filter applies one of the user\'s saved filters (list_recipe_filters) and anything given here wins over it. ' +
        'total_matches counts all matches, offset pages through them. Log one with log_recipe; read the ingredients and steps with get_recipe. Not the user\'s own saved meals (list_my_meals).',
      inputSchema: z.object({
        query: z.string().min(1).optional().describe('Part of the recipe name.'),
        ...filterShape,
        ...foodFilterShape,
        saved_filter: z.string().min(1).optional().describe('id or name of a saved filter (list_recipe_filters).'),
        limit: z.number().int().min(1).max(30).optional().describe('Defaults to 10.'),
        offset: z.number().int().min(0).optional(),
      }),
      annotations: READ,
    },
    guard('search_recipes', async ({ query, limit, offset, saved_filter, ...own }) => {
      const given = Object.fromEntries(Object.entries(own).filter(([, v]) => v !== undefined)) as RecipeFilter;
      const filter = saved_filter ? mergeFilters((await nagram.getRecipeFilter(saved_filter)).criteria, given) : given;
      const page = await nagram.searchRecipes(query, limit ?? 10, { offset, filter });
      return json({ results: page.items.map(r => recipeOut(r)), total_matches: page.total });
    }),
  );

  const savedFilterOut = (f: { filter_id: string; name: string; criteria: RecipeFilter }) => ({ filter_id: f.filter_id, name: f.name, criteria: f.criteria });

  register(
    'list_recipe_filters',
    {
      title: 'List my saved recipe filters',
      description: 'The recipe filters the user saved on the site ("Filtry"): a name and the criteria (diet, meals, calories, time, order...). Use one with search_recipes (saved_filter), or change it with save_recipe_filter.',
      inputSchema: z.object({}),
      annotations: READ,
    },
    guard('list_recipe_filters', async () => json({ filters: (await nagram.listRecipeFilters()).map(savedFilterOut) })),
  );

  register(
    'save_recipe_filter',
    {
      title: 'Save a recipe filter',
      description:
        'Save a named recipe filter ("Filtry") that shows on the site too, or replace the criteria of an existing one with filter_id (the criteria given replace the old ones entirely; foods saved by the site stay). ' +
        'Same criteria as search_recipes, but without foods, and the site\'s sliders apply: time 10-120 minutes, calories 50-850 kcal per portion (the end of a slider means no limit). A name used by another filter is refused. With filter_id and only a name, the filter is just renamed.',
      inputSchema: z.object({
        name: z.string().min(1).max(60).optional().describe('Required for a new filter; with filter_id it renames.'),
        filter_id: z.string().min(1).optional().describe('Replace this filter instead of creating one (list_recipe_filters).'),
        ...filterShape,
      }),
      annotations: OVERWRITE,
    },
    guard('save_recipe_filter', async ({ name, filter_id, ...criteria }) => {
      const saved = await nagram.saveRecipeFilter({ name, filterId: filter_id, criteria: Object.fromEntries(Object.entries(criteria).filter(([, v]) => v !== undefined)) as RecipeFilter });
      return json({ saved: savedFilterOut(saved) });
    }),
  );

  register(
    'delete_recipe_filter',
    {
      title: 'Delete a saved recipe filter',
      description: 'Delete one saved recipe filter (id or exact name from list_recipe_filters). Recipes are not touched. Confirm with the user first.',
      inputSchema: z.object({ filter: z.string().min(1).describe('filter_id or name.') }),
      annotations: OVERWRITE,
    },
    guard('delete_recipe_filter', async ({ filter }) => json({ deleted: savedFilterOut(await nagram.deleteRecipeFilter(filter)) })),
  );

  register(
    'list_modified_recipes',
    {
      title: 'List my modified recipes',
      description: 'The catalogue recipes the user saved a modified version of ("Modifikované recepty"), newest first, with nutrition per portion and the slug of the original (get_recipe). Read-only: modifications are made on the site.',
      inputSchema: z.object({ limit: z.number().int().min(1).max(50).optional().describe('Defaults to 20.'), offset: z.number().int().min(0).optional() }),
      annotations: READ,
    },
    guard('list_modified_recipes', async ({ limit, offset }) => {
      const page = await nagram.listModifiedRecipes(limit ?? 20, offset ?? 0);
      return json({ results: page.items.map(r => ({ ...recipeOut(r), original_recipe_slug: r.original_slug })), total: page.total });
    }),
  );

  register(
    'get_recipe',
    {
      title: 'Get a recipe',
      description:
        'One recipe in full: ingredients with amounts and nutrition, the steps, time and nutrition per portion, plus its weight: grams of one portion and of the whole finished dish and the nutrition per 100 g ' +
        '(the weight set on the recipe, else estimated from the ingredients; null when neither exists). Log it by weight with log_recipe grams.',
      inputSchema: z.object({ recipe: z.string().min(1).describe('recipe_id or slug from search_recipes.') }),
      annotations: READ,
    },
    guard('get_recipe', async ({ recipe }) => {
      const r = await nagram.getRecipe(recipe);
      return json({ ...recipeOut(r, await nagram.weightOf(r)), diet_types: r.diet_types, ingredients: r.ingredients, steps: r.steps });
    }),
  );

  register(
    'list_favorite_recipes',
    {
      title: 'List favourite recipes',
      description: 'The recipes the user marked as favourites, with nutrition per portion.',
      inputSchema: z.object({ limit: z.number().int().min(1).max(50).optional().describe('Defaults to 20.'), offset: z.number().int().min(0).optional() }),
      annotations: READ,
    },
    guard('list_favorite_recipes', async ({ limit, offset }) => {
      const page = await nagram.listFavoriteRecipes(limit ?? 20, offset ?? 0);
      return json({ results: page.items.map(r => recipeOut(r)), total: page.total });
    }),
  );

  register(
    'set_favorite_recipe',
    {
      title: 'Favourite or unfavourite a recipe',
      description: 'Mark (favorite: true) or unmark (false) a recipe as a favourite.',
      inputSchema: z.object({ recipe_id: z.string().min(1).describe('The recipe_id from search_recipes.'), favorite: z.boolean() }),
      annotations: ADD_IDEMPOTENT,
    },
    guard('set_favorite_recipe', async ({ recipe_id, favorite }) => {
      await nagram.setFavoriteRecipe(recipe_id, favorite);
      return json({ ok: true, recipe_id, favorite });
    }),
  );
}

export type { Nutrients };
