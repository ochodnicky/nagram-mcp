/**
 * Weights of recipes: pure arithmetic, no I/O.
 *
 * The site has no "log N grams of a recipe" call. A recipe line is written as a
 * number of portions (`portion_size`, at most 4 decimals), and that is what decides the
 * nutrition. The grams are only a label next to it (`in_cooked_grams`, a whole number
 * the site shows instead of the portions). So grams are converted to portions here, with
 * the weight of ONE portion of the FINISHED dish, taken the way the site's own diary dialog does:
 *   1. the recipe's own finished weight (`grams_per_portion`, "Recept v gramech"), else
 *   2. the sum of the ingredients of one portion, each times the site's cooking factor of its
 *      food category (recipes of type "Warm" only; the factors come from the site's tag list).
 * Source 2 is an estimate: the site counts an ingredient given in pieces or teaspoons at face value.
 */

import { scaleNutrients } from './nutrition.js';
import { type DiaryEntry, type Nutrients, type Recipe, type RecipeSummary } from './types.js';
import { round } from './util.js';

/** The largest quantity accepted in grams (a sanity bound: the site's diary dialog itself stops at 9999 g a line, but its API takes more). */
export const MAX_GRAMS = 50000;

export type CookingFactors = Record<string, number>;

export interface RecipeWeight {
  /** "recipe": the weight the author set. "estimated": derived from the ingredients, as the site does. */
  source: 'recipe' | 'estimated';
  /** Weight of one portion of the finished dish. */
  grams_per_portion: number;
  /** For the portion count the recipe was written for. */
  total_grams: number | null;
  /** Nutrition of 100 g of the finished dish. */
  per_100g: Nutrients;
  notes: string[];
}

const hasIngredients = (r: RecipeSummary | Recipe): r is Recipe => Array.isArray((r as Recipe).ingredients);

/** The weight of a recipe, or null when neither the recipe nor its ingredients say. `factors` null = the site's factors are unknown. */
export function recipeWeight(recipe: RecipeSummary | Recipe, factors: CookingFactors | null): RecipeWeight | null {
  let perPortion: number | null = recipe.grams_per_portion;
  let source: RecipeWeight['source'] = 'recipe';
  const notes: string[] = [];
  if (perPortion === null) {
    if (!hasIngredients(recipe) || recipe.ingredients.length === 0) return null;
    const warm = recipe.cooking_type === 'Warm';
    // Only "Warm" recipes need the site's factors; without them such an estimate is not possible.
    if (warm && factors === null) return null;
    source = 'estimated';
    let sum = 0;
    const odd = new Set<string>();
    for (const i of recipe.ingredients) {
      if (i.amount === null) continue;
      if (i.unit !== 'g' && i.unit !== 'ml') odd.add(i.unit);
      sum += i.amount * (warm ? (i.category !== null ? (factors?.[i.category] ?? 1) : 1) : 1);
    }
    perPortion = round(sum, 2);
    if (perPortion === null || perPortion <= 0) return null;
    notes.push('The recipe has no finished weight set, so this is estimated from its ingredients the way the site does it (cooking factors applied to "Warm" recipes).');
    if (odd.size > 0) notes.push(`Ingredients given in ${[...odd].join('/')} count at face value there, so the estimate can be well off; set the real weight of the cooked dish with finished_weight_g (create_my_recipe / update_my_recipe).`);
  }
  return {
    source,
    grams_per_portion: perPortion,
    total_grams: recipe.ideal_portions !== null ? Math.round(perPortion * recipe.ideal_portions) : null,
    per_100g: scaleNutrients(recipe.per_portion, 100 / perPortion, 1),
    notes,
  };
}

/** Grams of the finished dish → portions (what the site stores). At most 4 decimals, as the site allows. */
export function gramsToPortions(grams: number, gramsPerPortion: number): number {
  if (!Number.isFinite(grams) || grams <= 0) throw new RangeError('grams must be greater than 0.');
  if (grams > MAX_GRAMS) throw new RangeError(`grams must be at most ${MAX_GRAMS}.`);
  const portions = round(grams / gramsPerPortion, 4);
  if (portions === null || portions <= 0) throw new RangeError(`${grams} g is less than the site can record for this recipe (one portion is ${gramsPerPortion} g).`);
  return portions;
}

/** Portions → whole grams of the finished dish (the label the site shows). */
export const portionsToGrams = (portions: number, gramsPerPortion: number): number => Math.round(portions * gramsPerPortion);

export interface EntryQuantity {
  portions: number | null;
  /** Grams of the finished dish: the logged value, else portions times the recipe's portion weight; null when unknown. */
  grams: number | null;
  /** What the line was originally written in. */
  logged_in: 'grams' | 'portions';
  grams_per_portion: number | null;
}

/** The quantity of a recipe line of the diary in both units; null for a food line. */
export function entryQuantity(e: DiaryEntry): EntryQuantity | null {
  const r = e.recipe;
  if (e.kind !== 'recipe' || !r) return null;
  const perPortion = r.grams_per_portion ?? (r.cooked_grams !== null && r.portions !== null && r.portions > 0 ? round(r.cooked_grams / r.portions, 2) : null);
  const grams = r.cooked_grams ?? (perPortion !== null && r.portions !== null ? portionsToGrams(r.portions, perPortion) : null);
  return { portions: r.portions, grams, logged_in: r.cooked_grams !== null ? 'grams' : 'portions', grams_per_portion: perPortion };
}
