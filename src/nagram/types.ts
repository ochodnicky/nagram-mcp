/** Shapes the client returns and the constants they are built from. */

/** Meal slots as the site names them, with the Czech label the app shows. Order is the order of a day. */
export const MEALS = {
  Breakfast: 'Snídaně',
  Snack: 'Dopolední svačina',
  Lunch: 'Oběd',
  Late_snack: 'Odpolední svačina',
  Dinner: 'Večeře',
  Late_dinner: 'Druhá večeře',
} as const;
export type MealType = keyof typeof MEALS;
export const MEAL_TYPES = Object.keys(MEALS) as [MealType, ...MealType[]];

/** What the site measures a food in: grams, millilitres or whole pieces ("kus"). */
export type FoodUnit = 'g' | 'ml' | 'piece';
export const UNIT_FROM_SITE: Record<string, FoodUnit> = { Gram: 'g', Milliliter: 'ml', Piece: 'piece' };
export const UNIT_TO_SITE: Record<FoodUnit, string> = { g: 'Gram', ml: 'Milliliter', piece: 'Piece' };

/**
 * Nutrition figures; null means the site does not know the value (it is NOT zero).
 * Energy is kcal, everything else grams.
 */
export interface Nutrients {
  kcal: number | null;
  protein: number | null;
  carbohydrates: number | null;
  fat: number | null;
  fiber: number | null;
  sugars: number | null;
  saturated_fat: number | null;
  salt: number | null;
}
export const NUTRIENT_KEYS = ['kcal', 'protein', 'carbohydrates', 'fat', 'fiber', 'sugars', 'saturated_fat', 'salt'] as const;
export type NutrientKey = (typeof NUTRIENT_KEYS)[number];

/** Day goals as the site stores them (kJ and kcal both, grams for the rest). */
export interface Goals {
  kcal: number | null;
  kilojoules: number | null;
  protein: number | null;
  carbohydrates: number | null;
  fat: number | null;
  fiber: number | null;
  sugars: number | null;
  saturated_fat: number | null;
  salt: number | null;
}

/**
 * The named servings the site knows for a food ("po kusech, plátcích, odměrkách"), with the app's Czech labels.
 * The order is the app's: kinds of one group (slice, thin slice, thick slice) sit together.
 */
export const SERVING_NAMES: Record<string, string> = {
  slice: 'Plátek', slice_small: 'Tenký plátek', slice_large: 'Silný plátek',
  piece: 'Kus', piece_small: 'Malý kus', piece_large: 'Velký kus',
  espresso: 'Espresso', espresso_double: 'Doppio',
  cup: 'Šálek', cup_small: 'Malý šálek', cup_large: 'Velký šálek',
  glass: 'Sklenice', shot: 'Panák', scoop: 'Odměrka', handful: 'Hrst',
  tablespoon: 'Lžíce', baking: 'Na pečení', teaspoon: 'Lžička', pinch: 'Špetka',
  portion: 'Porce', portion_small: 'Malá porce', portion_large: 'Velká porce',
};

/** One named serving of a food. The diary does not remember it: a line is saved as the plain quantity. */
export interface Serving {
  /** The site's kind, e.g. "slice" or "scoop". */
  serving: string;
  name: string;
  /** The weight or count of ONE such serving, in the food's unit. */
  amount: number;
  /** True when the site has low confidence in the figure (the app labels it "Odhad" or asks the user for it). */
  estimate: boolean;
}

/** A food from the database or the user's own foods. Nutrition is for `per_amount` of `unit`. */
export interface Food {
  food_id: string;
  name: string;
  unit: string;
  /** The quantity the nutrition below refers to: 100 for g/ml, 1 for a piece. */
  per_amount: number;
  nutrients: Nutrients;
  /** The site's default portion, in `unit`. */
  portion_size: number | null;
  /** Package size in `unit` (a "(500g)" product), when known. */
  package_size: number | null;
  /** Nutrition of one default portion, computed exactly here. */
  per_portion: Nutrients | null;
  servings: Serving[];
  is_own: boolean;
  /** Own foods start as "Pending" (visible to you only). */
  status: string;
  /** True when the nutrition is an approximation (a cooked dish, an AI estimate). */
  approximate: boolean;
  /** How much of it the user logged last time, in `unit` (recent list only). */
  last_amount: number | null;
  /** Internal: the category that decides whether it counts as a drink (water log). */
  sub_food_category: string | null;
}

export interface RecipeSummary {
  recipe_id: string;
  slug: string;
  name: string;
  time_minutes: number | null;
  difficulty: string | null;
  meal_types: string[];
  /** Nutrition of ONE portion (logging N portions multiplies it by N). */
  per_portion: Nutrients;
  /** The portion count the recipe was written for. */
  ideal_portions: number | null;
  /** The weight of one portion of the FINISHED dish, when the author set it ("Recept v gramech"). Null: the site has no weight for it. */
  grams_per_portion: number | null;
  /** "Approved" for the catalogue; the user's own recipes start as "Pending" (usable at once, visible to this account only). */
  status: string | null;
}

/** A modification of a catalogue recipe the user saved ("Modifikované recepty"). Nutrition is per portion, as for any recipe. */
export interface ModifiedRecipe extends RecipeSummary {
  /** Slug of the catalogue recipe it was made from. */
  original_slug: string | null;
}

export interface RecipeIngredient {
  /** The food this line refers to. */
  food_id: string | null;
  name: string;
  amount: number | null;
  unit: string;
  nutrients: Nutrients;
  counted: boolean;
  /** The food category the site applies its cooking-weight factor to. */
  category: string | null;
}

export interface Recipe extends RecipeSummary {
  /** "Warm" recipes lose or gain weight in cooking (the site's factors); "Cold" ones do not. */
  cooking_type: string | null;
  steps: string[];
  ingredients: RecipeIngredient[];
  diet_types: string[];
}

/** One logged line of the diary. `entry_id` is what update, move and delete need. */
export interface DiaryEntry {
  entry_id: string;
  kind: 'food' | 'recipe';
  /** The food (kind food) or recipe (kind recipe) this line refers to. */
  item_id: string;
  name: string;
  /** Foods: quantity in `unit`. Recipes: number of portions. */
  amount: number | null;
  unit: string;
  nutrients: Nutrients;
  approximate: boolean;
  /** Foods only: category that marks a drink (a water log mirrors those lines). */
  sub_food_category: string | null;
  /** Recipe lines only: how the quantity was written down and what the site knows about the dish's weight. */
  recipe?: RecipeLine;
}

/** What a recipe line of the diary says about its quantity. `amount` of the line is always the portions. */
export interface RecipeLine {
  portions: number | null;
  /** Grams of the finished dish the user logged ("in_cooked_grams"); null when the line was logged in portions. */
  cooked_grams: number | null;
  /** Finished weight of one portion as the recipe states it; null when the recipe has none. */
  grams_per_portion: number | null;
  is_modification: boolean;
  slug: string | null;
}

export interface DiaryMeal {
  meal_id: string;
  meal_type: MealType | string;
  entries: DiaryEntry[];
}

export interface DiaryActivity {
  activity_id: string;
  activity: string;
  intensity: string | null;
  minutes: number | null;
  steps: number | null;
  energy_burnt: number | null;
  energy_unit: string | null;
}

export interface WaterLog {
  water_log_id: string;
  name: string;
  amount_ml: number | null;
  /** The diary entry this log mirrors (a drink), if any. */
  entry_id: string | null;
}

export interface DiaryDay {
  date: string;
  /** False when nothing exists on the site for this day yet. */
  exists: boolean;
  meals: DiaryMeal[];
  goals: Goals | null;
  note: string | null;
  water_goal_ml: number | null;
  water_logs: WaterLog[];
  activities: DiaryActivity[];
  /** Energy figures the site computed for the day (kcal), null when it has none. */
  calories_burned: number | null;
  basal_calories: number | null;
  weight: number | null;
}

export type DayOutcome =
  | { date: string; status: 'filled'; day: DiaryDay }
  | { date: string; status: 'empty' }
  | { date: string; status: 'error'; error: string };

export interface BodyRecord {
  date: string;
  weight: number | null;
  muscle_mass: number | null;
  body_fat: number | null;
  waist: number | null;
  hips: number | null;
  chest: number | null;
  thigh: number | null;
  arm: number | null;
}

export interface BodyInput {
  weight?: number | null;
  muscle_mass?: number | null;
  body_fat?: number | null;
  waist?: number | null;
  hips?: number | null;
  chest?: number | null;
  thigh?: number | null;
  arm?: number | null;
}

/** One day of the site's own statistics (weight_trend). Missing days are simply absent. */
export interface StatsDay {
  date: string;
  nutrients: Nutrients;
  water_l: number | null;
}

export interface SavedMeal {
  meal_id: string;
  name: string | null;
  meal_type: MealType | string;
  entries: DiaryEntry[];
  totals: Nutrients;
}
