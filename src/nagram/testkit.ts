/**
 * Shared helpers for tests that run the client against a fake nagram.cz.
 * Not a test itself. Everything here produces SYNTHETIC data in the shapes the
 * real site was observed to use; no real diary content belongs in the repository.
 */

import { DRINK_CATEGORIES, NagramClient } from './client.js';

export const realFetch = globalThis.fetch;

export const DRINK_CATEGORY = [...DRINK_CATEGORIES][0] as string;

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
let counter = 1000;
export const nextId = (): string => uuid(++counter);

export const EGG = uuid(1);
export const SKYR = uuid(2);
export const BEER = uuid(3);
export const RECIPE = uuid(4);
export const CAN = uuid(5);
/** A catalogue recipe with a finished weight (150 g a portion). */
export const RECIPE_GRAMS = uuid(6);
/** A sliced cheese with named servings (`serving_options`). */
export const CHEESE = uuid(7);
/** Food category the fake site gives a cooking factor of 0.8. */
export const MEAT_CATEGORY = uuid(60);

/** A signed-looking JWT whose payload carries `exp` and a fake user guid. */
export function fakeJwt(expiresInSeconds: number): string {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'none' })}.${b64({ exp: Math.floor(Date.now() / 1000) + expiresInSeconds, user_guid: uuid(99) })}.sig`;
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const FOODS: Record<string, Record<string, unknown>> = {
  [EGG]: { guid: EGG, name: 'Testovací vejce', calories: '75.5', weight_units: 'Piece', amount: '1.0', status: 'Approved', package_size: null, portion_size: '1.0', macro_specification: null, protein: '6.2', carbohydrates: '0.5', fat: '5.4', fiber: '0.0', sugars: '0.5', saturated_fats: '1.6', salt: '0.2', sub_food_category: uuid(50), is_own: false },
  [SKYR]: { guid: SKYR, name: 'Testovací skyr', calories: '60.0', weight_units: 'Gram', amount: '100.0', status: 'Approved', package_size: 140, portion_size: '140.0', macro_specification: null, protein: '11.0', carbohydrates: '4.0', fat: '0.2', fiber: null, sugars: null, saturated_fats: '0.1', salt: '0.1', sub_food_category: uuid(51), is_own: false },
  [CAN]: { guid: CAN, name: 'Testovací limonáda v plechovce', calories: '40.0', weight_units: 'Piece', amount: '1.0', status: 'Approved', package_size: null, portion_size: '1.0', macro_specification: null, protein: '0.0', carbohydrates: '10.0', fat: '0.0', fiber: '0.0', sugars: '10.0', saturated_fats: '0.0', salt: '0.04', sub_food_category: DRINK_CATEGORY, is_own: false },
  [BEER]: { guid: BEER, name: 'Testovací pivo', calories: '42.0', weight_units: 'Milliliter', amount: '100.0', status: 'Approved', package_size: 500, portion_size: '500.0', macro_specification: null, protein: '0.5', carbohydrates: '3.0', fat: '0.0', fiber: '0.0', sugars: '0.5', saturated_fats: '0.0', salt: '0.0', sub_food_category: DRINK_CATEGORY, is_own: false },
};

FOODS[CHEESE] = {
  guid: CHEESE, name: 'Testovací eidam', calories: '263.0', weight_units: 'Gram', amount: '100.0', status: 'Approved', package_size: 100, portion_size: '30.0', macro_specification: null, protein: '29.0', carbohydrates: '1.0', fat: '16.0', fiber: '0.0', sugars: '0.5', saturated_fats: '10.0', salt: '1.5', sub_food_category: uuid(52), is_own: false,
  // Unsorted, one without a confidence and one unusable, as the site's data can be.
  serving_options: [
    { kind: 'portion', grams: 40.0, source: 'admin', confidence: 'high' },
    { kind: 'piece', grams: 0, source: 'rule', confidence: 'high' },
    { kind: 'slice_small', grams: 12.5, source: 'knowledge' },
    { kind: 'slice', grams: 20.0, source: 'web', confidence: 'low' },
  ],
};

const RECIPES: Record<string, Record<string, unknown>> = {
  [RECIPE]: {
    guid: RECIPE, slug: 'testovaci-kure', name: 'Testovací kuře', time_minutes: 30, difficulty: 'Easy', meal_types: ['Lunch'], portion_size: 2, cooking_type: 'Warm', grams_per_portion: null,
    calories_in_total: '400.0', protein_in_total: '30.0', carbohydrates_in_total: '20.0', fat_in_total: '15.0', fiber_in_total: '3.0', sugars_in_total: '4.0', saturated_fats_in_total: '5.0', salt_in_total: '1.0',
    steps: { '0': { step_text: 'Ideální počet porcí 2.' }, '1': { step_text: 'Uvař.' }, '2': { step_text: 'Podávej.' } },
    ingredients: [{ name: 'Kuře', amount: '150.00', weight_units: 'Gram', count_macros: true, sub_food_category: MEAT_CATEGORY, macros: { calories: 200, protein: 30 } }],
    diet_types: ['Without restrictions'],
  },
  [RECIPE_GRAMS]: {
    guid: RECIPE_GRAMS, slug: 'testovaci-pizza', name: 'Testovací pizza', time_minutes: 45, difficulty: 'Easy', meal_types: ['Dinner'], portion_size: 2, cooking_type: 'Warm', grams_per_portion: '150.0000',
    calories_in_total: '400.0', protein_in_total: '20.0', carbohydrates_in_total: '50.0', fat_in_total: '12.0', fiber_in_total: '3.0', sugars_in_total: '4.0', saturated_fats_in_total: '5.0', salt_in_total: '1.0',
    steps: { '0': { step_text: 'Ideální počet porcí 2.' }, '1': { step_text: 'Upeč.' } },
    ingredients: [{ name: 'Těsto', amount: '200.00', weight_units: 'Gram', count_macros: true, sub_food_category: uuid(61), macros: { calories: 400, protein: 20 } }],
    diet_types: ['Without restrictions'],
  },
};

interface SiteItem {
  guid: string;
  ingredient_guid?: string;
  recipe_guid?: string;
  amount?: number;
  portion_size?: number;
  /** Grams of the finished dish, the label next to the portions. */
  in_cooked_grams?: number | null;
}
interface SiteMeal {
  guid: string;
  meal_type: string;
  items: SiteItem[];
}
interface SiteDay {
  guid: string;
  meals: SiteMeal[];
  note: string;
  water: Array<{ guid: string; amount: number; log_name: string; ingredient_guid: string | null }>;
}

/**
 * An in-memory stand-in for nagram.cz covering the routes the client uses.
 * It mirrors the behaviours the real site was observed to have: 404 with a stub
 * for an empty day, items inside meals, a copied day replacing the target.
 */
export class FakeSite {
  days = new Map<string, SiteDay>();
  calls: string[] = [];
  bodies: Array<{ method: string; path: string; body: unknown }> = [];
  logins = 0;
  refreshes = 0;
  /** Number of upcoming requests (after login) to answer with 429. */
  throttle = 0;
  throttleRetryAfter = '0';
  /** Seconds until the access token it hands out expires. */
  accessLifetime = 3600;
  /** Make DELETE /meal_day answer 400 "has logs" (a day with synced activities). */
  blockDayDelete = false;
  /** Answer 401 to the next authenticated request once. */
  rejectNextToken = false;
  /** Make the next water_intake POST fail. */
  failWater = false;
  goals: Record<string, number> = { kilojoules: 8368, calories: 2000, protein: 150, carbohydrates: 200, fat: 60, fiber: 30, sugars: 50, saturated_fats: 20, salt: 5 };
  body = new Map<string, Record<string, unknown>>();
  /** Saved meals ("moje jídla"), newest first, independent of any day. */
  saved: SiteMeal[] = [];
  savedNames = new Map<string, { name: string; description: string }>();
  /** Catalogue foods plus any own foods created during the test. */
  foods: Record<string, Record<string, unknown>> = { ...FOODS };
  /** Catalogue recipes plus the user's own (marked with `own`). */
  recipes: Record<string, Record<string, unknown>> = { ...RECIPES };
  /** The user's saved recipe filters, as the profile lists them. */
  userFilters: Array<Record<string, unknown>> = [];
  /** Modified recipes ("Modifikované recepty"). */
  modified: Array<Record<string, unknown>> = [
    { guid: uuid(70), name: 'Zapečenky Modifikace', slug: 'zapecenky-modifikace-70', og_recipe_slug: 'zapecenky-b163d832', portion_size: '1.0000', calories_in_total: '100.0', protein_in_total: '10.0', carbohydrates_in_total: '10.0', fat_in_total: '1.0', fiber_in_total: '1.0', sugars_in_total: '0.0', saturated_fats_in_total: '0.0', salt_in_total: '0.0' },
  ];
  /** Deleted recipes: diary lines logged from them keep their values (observed on the real site). */
  private archived: Record<string, Record<string, unknown>> = {};

  install(): void {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      return this.handle(url, init ?? {});
    }) as typeof fetch;
  }

  restore(): void {
    globalThis.fetch = realFetch;
  }

  client(over: Partial<ConstructorParameters<typeof NagramClient>[0]> = {}): NagramClient {
    return new NagramClient({ email: 'test@example.invalid', password: 'not-a-real-password', minIntervalMs: 0, maxRequestsPerMinute: 0, ...over });
  }

  private day(date: string, create = false): SiteDay | undefined {
    let d = this.days.get(date);
    if (!d && create) {
      d = { guid: nextId(), meals: [], note: '', water: [] };
      this.days.set(date, d);
    }
    return d;
  }

  private foodLine(item: SiteItem): Record<string, unknown> {
    const f = this.foods[item.ingredient_guid ?? ''] as Record<string, unknown>;
    const base = Number(f['amount']);
    const k = (item.amount ?? 0) / base;
    const scale = (v: unknown) => (v === null ? null : Math.round(Number(v) * k * 100) / 100);
    return {
      guid: item.guid, ingredient_guid: f['guid'], amount: (item.amount ?? 0).toFixed(1), name: f['name'], weight_units: f['weight_units'], status: 'Approved', is_own: false,
      package_size: f['package_size'], portion_size: f['portion_size'], macro_specification: null, sub_food_category: f['sub_food_category'],
      calories: scale(f['calories']), protein: scale(f['protein']), carbohydrates: scale(f['carbohydrates']), fat: scale(f['fat']), fiber: scale(f['fiber']), sugars: scale(f['sugars']), saturated_fats: scale(f['saturated_fats']), salt: scale(f['salt']),
    };
  }

  private recipeLine(item: SiteItem): Record<string, unknown> {
    const r = (this.recipes[item.recipe_guid ?? ''] ?? this.archived[item.recipe_guid ?? '']) as Record<string, unknown>;
    const k = item.portion_size ?? 1;
    const scale = (v: unknown) => Math.round(Number(v) * k * 10) / 10;
    return {
      guid: item.guid, recipe_guid: r['guid'], slug: r['slug'], name: r['name'], portion_size: k.toFixed(4), is_modification: false, in_cooked_grams: item.in_cooked_grams ?? null, grams_per_portion: r['grams_per_portion'] ?? null,
      calories_in_total: scale(r['calories_in_total']), protein_in_total: scale(r['protein_in_total']), carbohydrates_in_total: scale(r['carbohydrates_in_total']), fat_in_total: scale(r['fat_in_total']),
      fiber_in_total: scale(r['fiber_in_total']), sugars_in_total: scale(r['sugars_in_total']), saturated_fats_in_total: scale(r['saturated_fats_in_total']), salt_in_total: scale(r['salt_in_total']),
    };
  }

  /** The checks the real site makes on a recipe line: at most 4 decimals of portions, a whole number of grams, portions required to create. */
  private badRecipeLine(body: Record<string, unknown>): Response | null {
    const errors: Record<string, unknown[]> = {};
    if (body['portion_size'] !== undefined && !/^\d+(\.\d{1,4})?$/.test(String(body['portion_size']))) errors['portion_size'] = [{ message: 'Ensure that there are no more than 4 decimal places.', code: 'max_decimal_places' }];
    if (body['in_cooked_grams'] !== undefined && body['in_cooked_grams'] !== null && !Number.isInteger(body['in_cooked_grams'])) errors['in_cooked_grams'] = [{ message: 'A valid biginteger is required.', code: 'invalid' }];
    if (body['recipe'] !== undefined && body['portion_size'] === undefined) errors['portion_size'] = [{ message: 'This field is required.', code: 'required' }];
    return Object.keys(errors).length ? json(errors, 400) : null;
  }

  private mealOut(m: SiteMeal): Record<string, unknown> {
    return {
      guid: m.guid, meal_type: m.meal_type, order: null, name: null, description: null,
      ingredients: m.items.filter(i => i.ingredient_guid).map(i => this.foodLine(i)),
      recipes: m.items.filter(i => i.recipe_guid).map(i => this.recipeLine(i)),
    };
  }

  private dayOut(date: string, d: SiteDay): Record<string, unknown> {
    return {
      guid: d.guid, date, calories_burned: null, basal_calories: null, meals: d.meals.map(m => this.mealOut(m)), day_goals: this.goals, note: d.note, water_intake_goal: 2000,
      water_intake_logs: d.water, activity_logs: [], weight: null,
    };
  }

  /** An own recipe the way the site stores it: quantities per portion, nutrition per portion. */
  private buildRecipe(cur: Record<string, unknown> | null, body: Record<string, unknown>): Record<string, unknown> {
    const portions = Number(body['portion_size']);
    const ingredients = (body['ingredients'] as Array<Record<string, unknown>>).map(i => {
      const food = this.foods[String(i['ingredient'])] as Record<string, unknown>;
      const perPortion = Number(i['amount']) / portions;
      const k = perPortion / Number(food['amount']);
      const scale = (v: unknown) => (v === null ? null : Math.round(Number(v) * k * 10) / 10);
      return { guid: nextId(), name: food['name'], ingredient: food['guid'], amount: perPortion.toFixed(2), weight_units: food['weight_units'], count_macros: i['count_macros'], macros: { calories: scale(food['calories']), protein: scale(food['protein']) }, segment: i['segment'] };
    });
    const sum = (key: string) => Math.round(ingredients.reduce((s, i) => s + Number((i.macros as Record<string, unknown>)[key] ?? 0), 0) * 10) / 10;
    const guid = (cur?.['guid'] as string | undefined) ?? nextId();
    return {
      guid, slug: cur?.['slug'] ?? `${String(body['name']).toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${guid.slice(-8)}`, name: body['name'], status: 'Pending', own: true,
      portion_size: portions, grams_per_portion: body['grams_per_portion'] === undefined ? (cur?.['grams_per_portion'] ?? null) : body['grams_per_portion'], time_minutes: body['time_minutes'], resting_time: body['resting_time'] ?? null, difficulty: body['difficulty'] ?? 'Easy', cooking_type: body['cooking_type'] ?? 'Warm',
      meal_types: body['meal_types'] ?? [], no_side_dish: body['no_side_dish'] ?? false, diet_types: ['Without restrictions'], steps: body['steps'], ingredients,
      calories_in_total: String(sum('calories')), protein_in_total: String(sum('protein')), carbohydrates_in_total: '0', fat_in_total: '0', fiber_in_total: '0', sugars_in_total: '0', saturated_fats_in_total: '0', salt_in_total: '0',
      creator: { email: 'leak@example.invalid' },
    };
  }

  private findItem(guid: string): { day: SiteDay; meal: SiteMeal; item: SiteItem } | undefined {
    for (const day of this.days.values()) for (const meal of day.meals) for (const item of meal.items) if (item.guid === guid) return { day, meal, item };
    return undefined;
  }

  private findMeal(guid: string): { day: SiteDay; meal: SiteMeal; date: string } | undefined {
    for (const [date, day] of this.days) for (const meal of day.meals) if (meal.guid === guid) return { day, meal, date };
    const saved = this.saved.find(m => m.guid === guid);
    // A saved meal behaves like a meal that belongs to no day.
    return saved ? { day: { guid: '', meals: this.saved, note: '', water: [] }, meal: saved, date: '' } : undefined;
  }

  private authorised(init: RequestInit): boolean {
    const h = new Headers(init.headers);
    return (h.get('authorization') ?? '').startsWith('Bearer ');
  }

  handle(url: URL, init: RequestInit): Response {
    const method = init.method ?? 'GET';
    const path = url.pathname.replace(/^\/api/, '');
    const body: Record<string, unknown> = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    this.calls.push(`${method} ${path}${url.search}`);
    if (init.body) this.bodies.push({ method, path, body });

    if (path === '/login' && method === 'POST') {
      this.logins += 1;
      if (body['password'] !== 'not-a-real-password') return json([{ message: 'No active account found with the given credentials', code: 'NO_ACTIVE_ACCOUNT' }], 400);
      return json({ access: fakeJwt(this.accessLifetime), refresh: fakeJwt(86_400) });
    }
    if (path === '/refresh_token' && method === 'POST') {
      this.refreshes += 1;
      return json({ access: fakeJwt(this.accessLifetime), refresh: fakeJwt(86_400) });
    }
    // Public search needs no token, like the real site.
    const isPublic = path === '/ingredient' && method === 'GET';
    if (!isPublic && !this.authorised(init)) return json({ message: 'Authentication credentials were not provided.', code: 'not_authenticated' }, 401);
    if (this.rejectNextToken) {
      this.rejectNextToken = false;
      return json({ message: 'Given token not valid', code: 'token_not_valid' }, 401);
    }
    if (this.throttle > 0) {
      this.throttle -= 1;
      return json({ message: 'Request was throttled. Expected available in 1 seconds.', code: 'throttled' }, 429, { 'retry-after': this.throttleRetryAfter });
    }

    let m: RegExpExecArray | null;

    if (path === '/ingredient' && method === 'GET') {
      const guid = url.searchParams.get('guid');
      const search = url.searchParams.get('search');
      const all = Object.values(this.foods);
      const results = guid ? all.filter(f => f['guid'] === guid) : all.filter(f => String(f['name']).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().includes(search ?? ''));
      return json({ count: results.length, results });
    }
    if ((m = /^\/ingredient_short\/(\d+)\/all$/.exec(path))) return m[1] === '8590000000001' ? json([FOODS[SKYR]]) : json({ detail: 'Ingredient not found' }, 404);
    if (path === '/favorite_ingredients') return json({ count: 2, results: [FOODS[EGG], FOODS[SKYR]] });
    if (path === '/ingredient/personal') {
      const q = url.searchParams.get('search') ?? '';
      const own = Object.values(this.foods).filter(f => f['is_own'] === true && String(f['name']).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().includes(q));
      return json({ count: own.length, results: own });
    }
    if (path === '/recipe' && method === 'GET') {
      if (url.searchParams.get('creator')) {
        const own = Object.values(this.recipes).filter(r => r['own'] === true).reverse();
        return json({ count: own.length, results: own });
      }
      return json({ count: 1, results: [RECIPES[RECIPE]] });
    }
    if (path === '/recipe' && method === 'POST') {
      const missing = ['steps', 'portion_size', 'time_minutes', 'ingredients'].filter(k => body[k] === undefined || (Array.isArray(body[k]) && (body[k] as unknown[]).length === 0));
      if (!body['name'] || missing.length) return json(Object.fromEntries([...(body['name'] ? [] : ['name']), ...missing].map(k => [k, [{ message: 'This field is required.', code: 'required' }]])), 400);
      if (body['difficulty'] !== undefined && !['Easy', 'Medium', 'Difficult'].includes(String(body['difficulty']))) return json({ difficulty: [{ message: `"${body['difficulty']}" is not a valid choice.`, code: 'invalid_choice' }] }, 400);
      const recipe = this.buildRecipe(null, body);
      this.recipes[recipe['guid'] as string] = recipe;
      return json(recipe, 201);
    }
    if ((m = /^\/recipe\/([^/]+)$/.exec(path)) && (method === 'PATCH' || method === 'DELETE')) {
      const cur = Object.values(this.recipes).find(r => (r['guid'] === m![1] || r['slug'] === m![1]) && r['own'] === true);
      if (!cur) return json({ detail: 'No Recipe matches the given query.' }, 404);
      if (method === 'DELETE') {
        this.archived[cur['guid'] as string] = cur;
        delete this.recipes[cur['guid'] as string];
        return json(null, 204);
      }
      const steps = Object.entries(body['steps'] as Record<string, { step_title: string | null }>);
      if (steps.some(([k, v]) => k !== '0' && !v.step_title)) return json([{ message: 'Incorrect recipe steps format', code: 'INCORRECT_STEPS_FORMAT' }], 400);
      const updated = this.buildRecipe(cur, body);
      this.recipes[updated['guid'] as string] = updated;
      return json(updated);
    }
    if (path === '/recipe/favorites') return json({ count: 1, results: [RECIPES[RECIPE]] });
    if ((m = /^\/recipe\/([^/]+)$/.exec(path)) && method === 'GET') {
      const r = Object.values(this.recipes).find(x => x['slug'] === m![1] || x['guid'] === m![1]);
      return r ? json(r) : json({ detail: 'Not found.' }, 404);
    }
    if (path === '/meal_day' && method === 'GET') {
      const prefix = `${url.searchParams.get('year')}-${url.searchParams.get('month')}`;
      const results = [...this.days.entries()].filter(([date, d]) => date.startsWith(prefix) && d.meals.length > 0).map(([date, d]) => ({ date, meals: d.meals.map(x => ({ guid: x.guid, meal_type: x.meal_type })) }));
      return json({ count: results.length, results });
    }
    if ((m = /^\/meal_day\/(\d{4}-\d{2}-\d{2})$/.exec(path))) {
      const date = m[1] as string;
      if (method === 'DELETE') {
        const d = this.day(date);
        if (!d) return json({ detail: 'No MealDay matches the given query.' }, 404);
        // The real site refuses to delete a day that still has water logs of its own, or synced activities.
        if (this.blockDayDelete || d.water.some(w => w.ingredient_guid === null)) return json([{ message: 'MealDay cannot be deleted because it has logs.', code: 'RELATED_LOGS_EXIST' }], 400);
        this.days.delete(date);
        return json(null, 204);
      }
      const d = this.day(date);
      return d ? json(this.dayOut(date, d)) : json({ water_intake_goal: 2000, has_body_comp: false, weight: 0 }, 404);
    }
    if (path === '/meal' && method === 'POST') {
      const d = this.day(String(body['date']), true) as SiteDay;
      const meal: SiteMeal = { guid: nextId(), meal_type: String(body['meal_type']), items: [] };
      d.meals.push(meal);
      return json({ guid: meal.guid, meal_type: meal.meal_type }, 201);
    }
    if ((m = /^\/meal\/([^/]+)$/.exec(path)) && method === 'DELETE') {
      const found = this.findMeal(m[1] as string);
      if (found) {
        if (found.date === '') this.saved = this.saved.filter(x => x !== found.meal);
        else found.day.meals = found.day.meals.filter(x => x !== found.meal);
      }
      return json(null, 204);
    }
    if ((m = /^\/meal\/([^/]+)\/duplicate_meal$/.exec(path))) {
      const src = this.findMeal(m[1] as string);
      if (!src) return json({ detail: 'Not found.' }, 404);
      if (!body['meal_type']) return json({ meal_type: [{ message: 'This field is required.', code: 'required' }] }, 400);
      const d = this.day(String(body['date']), true) as SiteDay;
      if (body['overwrite_guid']) d.meals = d.meals.filter(x => x.guid !== body['overwrite_guid']);
      const copy: SiteMeal = { guid: nextId(), meal_type: String(body['meal_type']), items: src.meal.items.map(i => ({ ...i, guid: nextId() })) };
      d.meals.push(copy);
      return json(this.mealOut(copy), 201);
    }
    if ((m = /^\/meal_day\/(\d{4}-\d{2}-\d{2})\/duplicate_day$/.exec(path))) {
      const src = this.day(m[1] as string);
      if (!src) return json({ detail: 'Not found.' }, 404);
      const date = String(body['date']);
      const old = this.day(date);
      // REPLACES the meals; the note and the plain water logs stay, the mirrors of the replaced lines go with them (observed on the real site).
      const d: SiteDay = { guid: old?.guid ?? nextId(), note: old?.note ?? '', water: (old?.water ?? []).filter(w => w.ingredient_guid === null), meals: src.meals.map(x => ({ guid: nextId(), meal_type: x.meal_type, items: x.items.map(i => ({ ...i, guid: nextId() })) })) };
      this.days.set(date, d);
      return json(this.dayOut(date, d), 201);
    }
    if (path === '/meal_ingredient' && method === 'POST') {
      const found = this.findMeal(String(body['meal']));
      if (!found) return json({ meal: [{ message: 'Invalid pk', code: 'does_not_exist' }] }, 400);
      const item: SiteItem = { guid: nextId(), ingredient_guid: String(body['ingredient']), amount: Number(body['amount']) };
      found.meal.items.push(item);
      return json(this.foodLine(item), 201);
    }
    if (path === '/meal_recipe' && method === 'POST') {
      const found = this.findMeal(String(body['meal']));
      if (!found) return json({ meal: [{ message: 'Invalid pk', code: 'does_not_exist' }] }, 400);
      const bad = this.badRecipeLine(body);
      if (bad) return bad;
      if (found.meal.items.some(i => i.recipe_guid === String(body['recipe']))) return json([{ message: 'Recipe already added.', code: 'RECIPE_ALREADY_ADDED' }], 400);
      const item: SiteItem = { guid: nextId(), recipe_guid: String(body['recipe']), portion_size: Number(body['portion_size']), in_cooked_grams: (body['in_cooked_grams'] as number | undefined) ?? null };
      found.meal.items.push(item);
      return json(this.recipeLine(item), 201);
    }
    if ((m = /^\/(meal_ingredient|meal_recipe)\/([^/]+)$/.exec(path))) {
      const found = this.findItem(m[2] as string);
      if (!found) return json({ detail: 'Not found.' }, 404);
      if (method === 'DELETE') {
        found.meal.items = found.meal.items.filter(x => x !== found.item);
        return json(null, 204);
      }
      if (body['amount'] !== undefined) found.item.amount = Number(body['amount']);
      if (m[1] === 'meal_recipe') {
        const bad = this.badRecipeLine(body);
        if (bad) return bad;
        if (body['in_cooked_grams'] !== undefined) found.item.in_cooked_grams = body['in_cooked_grams'] as number | null;
      }
      if (body['portion_size'] !== undefined) found.item.portion_size = Number(body['portion_size']);
      if (body['meal'] && body['meal'] !== found.meal.guid) {
        const target = this.findMeal(String(body['meal']));
        if (target) {
          found.meal.items = found.meal.items.filter(x => x !== found.item);
          target.meal.items.push(found.item);
        }
      }
      return json(m[1] === 'meal_ingredient' ? this.foodLine(found.item) : this.recipeLine(found.item));
    }
    if (path === '/water_intake' && method === 'POST') {
      if (this.failWater) {
        this.failWater = false;
        return json({ detail: 'boom' }, 500);
      }
      const d = this.day(String(body['date']), true) as SiteDay;
      const log = { guid: nextId(), amount: Number(body['amount']), log_name: String(body['log_name']), ingredient_guid: (body['ingredient_guid'] as string | undefined) ?? null };
      d.water.push(log);
      return json(log, 201);
    }
    if ((m = /^\/water_intake\/([^/]+)$/.exec(path))) {
      for (const d of this.days.values()) {
        const log = d.water.find(w => w.guid === m![1]);
        if (!log) continue;
        if (method === 'DELETE') d.water = d.water.filter(w => w !== log);
        else Object.assign(log, { amount: Number(body['amount']), log_name: String(body['log_name']) });
        return method === 'DELETE' ? json(null, 204) : json(log);
      }
      return json({ detail: 'Not found.' }, 404);
    }
    if (path === '/meal_day/set_note' && method === 'POST') {
      const d = this.day(String(body['date']), true) as SiteDay;
      d.note = String(body['note']);
      return json({ guid: d.guid, date: body['date'], note: d.note });
    }
    if (path === '/meal_day/update_day_goals' || path === '/meal_day/bulk_update_goals') {
      Object.assign(this.goals, { ...body, date: undefined, start_date: undefined });
      return path.endsWith('update_day_goals') ? json(null, 204) : json([body['start_date']]);
    }
    if ((m = /^\/user\/([^/]+)\/macros_premium$/.exec(path))) return json({ ...body });
    if ((m = /^\/user\/([^/]+)\/favorites$/.exec(path))) return json({ guid: m[1], email: 'leak@example.invalid', favorites: body['favorites'] });
    if ((m = /^\/user\/([^/]+)$/.exec(path)) && method === 'GET') {
      return json({
        guid: m[1], email: 'leak@example.invalid', birth_date: '1990-01-01', street: 'Testovací 1', height: 180, sex: 'male', nutrition_goal: 'reduce', bmr_multiplier: '1.35',
        filters: this.userFilters,
        premium: { ...this.goals, expiry_date: '2099-01-01T00:00:00Z', plan: { name: 'Prémium ročně' } },
      });
    }
    if (path === '/user/toggle_favorite_ingredient') return json(null, 204);
    if (path === '/ingredient' && method === 'POST') {
      // The real site refuses more than one decimal place.
      const tooPrecise = ['calories', 'protein', 'carbohydrates', 'fat', 'fiber', 'sugars', 'saturated_fats', 'salt', 'portion_size'].filter(k => typeof body[k] === 'number' && Math.round((body[k] as number) * 10) / 10 !== body[k]);
      if (tooPrecise.length) return json(Object.fromEntries(tooPrecise.map(k => [k, [{ message: 'Ensure that there are no more than 1 decimal places.', code: 'max_decimal_places' }]])), 400);
      const g = nextId();
      const food = { guid: g, name: body['name'], calories: String(body['calories']), weight_units: body['weight_units'], amount: String(body['amount']), status: 'Pending', package_size: body['package_size'], portion_size: body['portion_size'], macro_specification: null, protein: String(body['protein']), carbohydrates: String(body['carbohydrates']), fat: String(body['fat']), fiber: String(body['fiber']), sugars: body['sugars'], saturated_fats: body['saturated_fats'], salt: body['salt'], sub_food_category: uuid(52), is_own: true };
      this.foods[g] = food;
      return json({ ...food, creator: { email: 'leak@example.invalid' } }, 201);
    }
    if (path === '/body_composition' && method === 'GET') {
      const prefix = `${url.searchParams.get('year')}-${url.searchParams.get('month')}`;
      const results = [...this.body.entries()].filter(([d]) => d.startsWith(prefix)).map(([, r]) => r);
      return json({ count: results.length, results });
    }
    if (path === '/body_composition' && method === 'POST') {
      const rec = { date: body['date'], weight: null, muscle_mass: null, body_fat: null, waist_girth: null, hips_girth: null, chest_girth: null, thigh_girth: null, arm_girth: null, ...body };
      this.body.set(String(body['date']), rec);
      return json(rec, 201);
    }
    if ((m = /^\/body_composition\/(\d{4}-\d{2}-\d{2})$/.exec(path)) && method === 'PATCH') {
      const rec = { ...(this.body.get(m[1] as string) ?? {}), ...body };
      this.body.set(m[1] as string, rec);
      return json(rec);
    }
    if ((m = /^\/weight_trend\/([^/]+)$/.exec(path))) {
      return json({ macros: { calories: [{ x: '2026-11-10', y: 2000 }, { x: '2026-11-11', y: 1800.123 }], protein: [{ x: '2026-11-10', y: 150 }], total_water_intake: [{ x: '2026-11-10', y: 1.5 }], weight: [{ x: '2026-11-10', y: 82.4 }] } });
    }
    if (path === '/meal/saved_user_meals') {
      const results = this.saved.map(m => ({ ...this.mealOut(m), ...this.savedNames.get(m.guid) }));
      return json({ count: results.length, results });
    }
    if ((m = /^\/meal\/([^/]+)\/save_user_meal$/.exec(path))) {
      const src = this.findMeal(m[1] as string);
      if (!src) return json({ detail: 'Not found.' }, 404);
      const copy: SiteMeal = { guid: nextId(), meal_type: String(body['meal_type']), items: src.meal.items.map(i => ({ ...i, guid: nextId() })) };
      this.saved.unshift(copy);
      this.savedNames.set(copy.guid, { name: String(body['name']), description: String(body['description'] ?? '') });
      return json({ ...this.mealOut(copy), ...this.savedNames.get(copy.guid) }, 201);
    }
    if (path === '/user_filter' && method === 'POST') {
      const missing = ['name', 'diet_types', 'dietary_preference', 'dietary_goal'].filter(k => body[k] === undefined);
      if (missing.length) return json(Object.fromEntries(missing.map(k => [k, [{ message: 'This field is required.', code: 'required' }]])), 400);
      const f = { id: this.userFilters.length + 100, guid: nextId(), ...body };
      this.userFilters.unshift(f);
      return json(f, 201);
    }
    if ((m = /^\/user_filter\/([^/]+)$/.exec(path))) {
      const at = this.userFilters.findIndex(f => f['guid'] === m![1]);
      if (at < 0) return json({ detail: 'Not found.' }, 404);
      if (method === 'DELETE') {
        this.userFilters.splice(at, 1);
        return json(null, 204);
      }
      this.userFilters[at] = { ...this.userFilters[at], ...body };
      return json(this.userFilters[at]);
    }
    if (path === '/tag' && method === 'GET') return json({ tags: [], cooked_weight_factors: { [MEAT_CATEGORY]: 0.8 }, ordered_tags: { tags: [] } });
    if (path === '/recipe_modified' && method === 'GET') return json({ count: this.modified.length, results: this.modified });
    if (path === '/meal/set_meal_orders' && method === 'POST') {
      // Like the real site: an unknown id is ignored without a word.
      const order = new Map((body as unknown as Array<{ guid: string; order: number }>).map(o => [o.guid, o.order]));
      this.saved.sort((a, b) => (order.get(a.guid) ?? 1e9) - (order.get(b.guid) ?? 1e9));
      return json(null, 204);
    }
    if (path === '/meal_plan/set_water_goal') return json(null, 204);
    return json({ detail: `fake site has no route for ${method} ${path}` }, 404);
  }
}
