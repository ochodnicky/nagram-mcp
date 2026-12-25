/**
 * Client for nagram.cz.
 *
 * There is no public API: the endpoints below are the ones the site's own web
 * app calls (https://nagram.cz/api, JSON over HTTPS, JWT bearer tokens). They
 * can change without notice; scripts/smoke.mjs re-checks them against a live
 * account.
 *
 * Behaviour the site's own web app implements in the browser and this client
 * therefore has to reproduce:
 *  - Items live inside meals, so logging a food means finding or creating the
 *    meal slot first; the last item leaving a meal deletes the meal.
 *  - Drinks are mirrored by a water log (`water_intake`) keyed by the diary
 *    line; the browser creates, updates and deletes it, the API does not.
 *  - Copying a whole day REPLACES the target day.
 *
 * The site throttles bursts (HTTP 429 "Expected available in N seconds"), so
 * every request goes through one queue with a minimum spacing and a back-off.
 */

import {
  isFatal,
  currentCallContext,
  isRecord,
  num,
  round,
  NagramAuthError,
  NagramError,
  NagramThrottledError,
  NagramTimeoutError,
  normalizeText,
  outsideCallContext,
  assertCalendarDate,
  enumerateDays,
  monthsBetween,
  todayPrague,
  daysBetween,
  shiftDate,
} from './util.js';
import {
  parseBody,
  parseDay,
  parseFood,
  parseFoodEntry,
  parseGoals,
  parseMeal,
  parseModifiedRecipe,
  parseRecipe,
  parseRecipeEntry,
  parseRecipeSummary,
  parseSavedMeal,
  parseStats,
  parseWaterLog,
} from './parse.js';
import { kcalToKj, kjToKcal } from './nutrition.js';
import { type CookingFactors, entryQuantity, gramsToPortions, MAX_GRAMS, portionsToGrams, recipeWeight, type RecipeWeight } from './recipe-weight.js';
import { filterToQuery, filterToStored, isEmptyFilter, parseSavedFilter, type RecipeFilter, type SavedFilter } from './recipe-filter.js';
import {
  type BodyInput,
  type BodyRecord,
  type DayOutcome,
  type DiaryDay,
  type DiaryEntry,
  type Food,
  type FoodUnit,
  type Goals,
  type MealType,
  type ModifiedRecipe,
  type Recipe,
  type RecipeSummary,
  type SavedMeal,
  type StatsDay,
  type WaterLog,
  UNIT_TO_SITE,
} from './types.js';

export * from './util.js';
export * from './types.js';
export * from './recipe-filter.js';
export * from './recipe-weight.js';

const BASE = 'https://nagram.cz/api';
const UA = 'Mozilla/5.0 (compatible; nagram-mcp)';

export const REQUEST_TIMEOUT_MS = 20_000;
/** Longest span the per-day tools read; every day is one request to the site. */
export const MAX_RANGE_DAYS = 14;
export const MAX_RANKING_DAYS = 31;
export const MAX_EXPORT_DAYS = 31;
export const MAX_STATS_DAYS = 90;
export const MAX_BODY_DAYS = 366;

/**
 * Food categories the site treats as drinks: logging one also writes a water
 * log. These are the `drinksGuids` of the web app's public runtime config.
 */
export const DRINK_CATEGORIES: ReadonlySet<string> = new Set(['8f04ee03-2dc9-4108-bc24-f0890d71c344', '617208d8-be65-4b1b-b2ff-d1db14b7c22b']);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EAN = /^\d{8}(\d{4,6})?$/;

export interface NagramCredentials {
  email: string;
  password: string;
  /** Per-request time limit in milliseconds. Defaults to REQUEST_TIMEOUT_MS. */
  requestTimeoutMs?: number;
  /** Minimum gap between two requests to the site. Defaults to 150 ms; tests use 0. */
  minIntervalMs?: number;
  /** Longest single wait for a 429 before giving up. Defaults to 65 s (the site's window is 60 s). */
  maxThrottleWaitMs?: number;
  /**
   * Requests per rolling minute this client allows itself. The site refuses more
   * than 60 per minute per account (HTTP 429), so the default leaves headroom: 52.
   * 0 disables the limiter (tests).
   */
  maxRequestsPerMinute?: number;
  /** Length of the limiter's window in milliseconds. Defaults to 60 s; tests shorten it. */
  rateWindowMs?: number;
}

interface Tokens {
  access: string;
  refresh: string;
}

interface Reply {
  status: number;
  text: string;
  headers: Headers;
}

/** Waits `ms`; a cancelled call ends the wait with a NagramTimeoutError (so loops over many requests stop, see isFatal). */
const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const cancelled = () => new NagramTimeoutError('The call was cancelled. Nothing further was sent.', { cause: signal?.reason });
    if (signal?.aborted) return reject(cancelled());
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(cancelled());
      },
      { once: true },
    );
  });

function jwtPayload(token: string): Record<string, unknown> | null {
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** True when the token is missing an expiry, expired, or expires within `marginSeconds`. */
function expiresSoon(token: string, marginSeconds = 60): boolean {
  const exp = num(jwtPayload(token)?.['exp']);
  return exp === null || exp * 1000 < Date.now() + marginSeconds * 1000;
}

/** The messages in an error body, whatever shape the site used ({message}, {detail}, [{message}], {field: [{message}]}). */
export function describeError(text: string): string {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return text.slice(0, 160).trim();
  }
  const messages: string[] = [];
  const walk = (value: unknown, field?: string): void => {
    if (typeof value === 'string') messages.push(field ? `${field}: ${value}` : value);
    else if (Array.isArray(value)) value.forEach(v => walk(v, field));
    else if (isRecord(value)) {
      if (typeof value['message'] === 'string') walk(value['message'], field);
      else if (typeof value['detail'] === 'string') walk(value['detail'], field);
      else for (const [k, v] of Object.entries(value)) walk(v, k);
    }
  };
  walk(body);
  return messages.slice(0, 4).join('; ') || text.slice(0, 160).trim();
}

/** Seconds the site asks us to wait after a 429, from the header or the "Expected available in N seconds" message. */
function throttleWaitMs(reply: Reply): number | null {
  const header = num(reply.headers.get('retry-after'));
  if (header !== null) return Math.ceil(header * 1000);
  const m = /available in (\d+(?:\.\d+)?) second/i.exec(reply.text);
  return m ? Math.ceil(Number(m[1]) * 1000) + 300 : null;
}

export interface EntryContext {
  day: DiaryDay;
  mealId: string;
  mealType: string;
  entry: DiaryEntry;
  mealEntryCount: number;
}

export interface LogResult {
  date: string;
  meal_type: string;
  meal_id: string;
  created_meal: boolean;
  entry: DiaryEntry;
  /** Set when the drink's water log could not be written; the diary line itself was saved. */
  warnings: string[];
}

/** How much of a food: exactly one of `amount` (with `unit`), `portions` or `serving` (with `count`). */
export interface Quantity {
  amount?: number;
  unit?: FoodUnit;
  /** Number of default portions. */
  portions?: number;
  /** A named serving of the food, e.g. "slice"; see Food.servings. */
  serving?: string;
  /** How many of `serving`; 1 when left out. */
  count?: number;
}

export interface OwnFoodInput {
  name: string;
  unit: FoodUnit;
  kcal: number;
  protein: number;
  carbohydrates: number;
  fat: number;
  fiber?: number | null;
  sugars?: number | null;
  saturated_fat?: number | null;
  salt?: number | null;
  portion_size?: number | null;
  package_size?: number | null;
}

export interface RecipeInput {
  name: string;
  /** How many portions the quantities below make. */
  portions: number;
  timeMinutes: number;
  /** Quantities of the WHOLE recipe, in each food's own unit. */
  ingredients: Array<{ foodId: string } & Quantity>;
  steps: string[];
  restingMinutes?: number;
  difficulty?: 'Easy' | 'Medium' | 'Difficult';
  cookingType?: 'Warm' | 'Cold';
  mealTypes?: MealType[];
  noSideDish?: boolean;
  /** Weight in grams of the WHOLE finished dish (what the scale says after cooking); null removes it. */
  finishedWeightGrams?: number | null;
}

export interface GoalsInput {
  kcal?: number;
  kilojoules?: number;
  protein?: number;
  carbohydrates?: number;
  fat?: number;
  fiber?: number;
  sugars?: number;
  saturated_fat?: number;
  salt?: number;
}

export interface Page<T> {
  items: T[];
  total: number;
}

export class NagramClient {
  private tokens: Tokens | null = null;
  private userGuid: string | null = null;
  private authInFlight: Promise<void> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private lastRequestAt = 0;
  /** Start times of the requests made in the last minute, for the rolling-window limiter. */
  private readonly recent: number[] = [];

  // Past days rarely change, so reads of them are kept for a few minutes (the site allows only 60
  // requests a minute). Today and later days are never cached, every write clears the lot, and the
  // reads that verify a write bypass the cache, so a stale answer can never pass for confirmation.
  private static readonly CACHE_TTL_MS = 5 * 60_000;
  private readonly dayCache = new Map<string, { at: number; day: DiaryDay }>();
  /** Bumped by every write; a read that started before one must not populate the cache (it may predate the write). */
  private generation = 0;
  /** The site's cooking-weight factors (food category → factor); they hardly ever change, so they are kept for the session. */
  private cookingFactors: { at: number; factors: CookingFactors | null } | null = null;
  private factorsInFlight: Promise<CookingFactors | null> | null = null;
  /** Multi-step writes (find the meal, create it, add the line, mirror the water) run one at a time. */
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(private readonly credentials: NagramCredentials) {
    // Two overlapping tool calls must not both decide "this day has no Lunch yet" and create two blocks,
    // or roll back a block the other one has just filled. So the multi-step writes are serialised.
    for (const name of ['logFood', 'logRecipe', 'updateEntry', 'deleteEntry', 'deleteDay', 'copyMeal', 'copyDay', 'logSavedMeal', 'createSavedMeal', 'saveMealFromDiary', 'deleteSavedMeal', 'createRecipe', 'updateRecipe', 'deleteRecipe'] as const) {
      const original = this[name].bind(this) as (...args: unknown[]) => Promise<unknown>;
      (this as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => this.exclusive(() => original(...args));
    }
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(fn, fn);
    this.writeChain = run.catch(() => undefined);
    return run;
  }

  // ================================================================= transport

  /** Runs `fn` after every earlier request, with at least `minIntervalMs` since the last one finished. */
  private schedule<T>(fn: () => Promise<T>): Promise<T> {
    const gap = this.credentials.minIntervalMs ?? 150;
    const run = this.queue.then(async () => {
      const wait = this.lastRequestAt + gap - Date.now();
      if (wait > 0) await sleep(wait);
      try {
        return await fn();
      } finally {
        this.lastRequestAt = Date.now();
      }
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Waits until sending one more request keeps us under the site's per-minute limit. */
  private async admit(signal?: AbortSignal): Promise<void> {
    const limit = this.credentials.maxRequestsPerMinute ?? 52;
    const window = this.credentials.rateWindowMs ?? 60_000;
    if (limit <= 0) return;
    for (;;) {
      const now = Date.now();
      while (this.recent.length > 0 && (this.recent[0] as number) <= now - window) this.recent.shift();
      if (this.recent.length < limit) break;
      await sleep((this.recent[0] as number) + window - now + 50, signal);
    }
    this.recent.push(Date.now());
  }

  /** One HTTP exchange, inside the queue, with the 429 back-off. Never throws for an HTTP status. */
  private http(path: string, init: { method?: string; body?: unknown; token?: string | null; login?: boolean } = {}): Promise<Reply> {
    const timeoutMs = this.credentials.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    const maxWait = this.credentials.maxThrottleWaitMs ?? 65_000;
    const context = currentCallContext();
    const caller = context?.signal;
    const method = init.method ?? 'GET';

    return this.schedule(async () => {
      for (let attempt = 0; ; attempt++) {
        await this.admit(caller);
        const signal = caller ? AbortSignal.any([caller, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
        const headers: Record<string, string> = { 'User-Agent': UA, Accept: 'application/json' };
        if (init.token) headers['Authorization'] = `Bearer ${init.token}`;
        if (init.body !== undefined) headers['Content-Type'] = 'application/json';
        let reply: Reply;
        try {
          const response = await fetch(BASE + path, {
            method,
            headers,
            body: init.body === undefined ? undefined : JSON.stringify(init.body),
            redirect: 'manual',
            signal,
          });
          reply = { status: response.status, text: await response.text(), headers: response.headers };
        } catch (error) {
          if (signal.aborted) {
            const reason = caller?.aborted ? 'the call was cancelled' : `the site did not answer within ${Math.round(timeoutMs / 1000)} s`;
            const where = path.split('?')[0];
            throw new NagramTimeoutError(
              init.login
                ? `Logging in to nagram.cz failed: ${reason}. Nothing was changed; try again later.`
                : context?.readOnly
                ? `${where}: ${reason}. Nothing was changed; try again later or with a shorter date range.`
                : `${where}: ${reason}. If this was a change, it may or may not have been saved — check (for example with get_day) before trying again.`,
              { cause: error },
            );
          }
          throw error;
        }
        if (reply.status !== 429) return reply;
        const wait = throttleWaitMs(reply) ?? 10_000;
        if (attempt >= 2 || wait > maxWait) {
          throw new NagramThrottledError(
            `nagram.cz is rate-limiting requests (HTTP 429, retry in about ${Math.ceil(wait / 1000)} s). Wait a minute and try again, or ask for a shorter date range.`,
          );
        }
        await sleep(wait, caller);
      }
    });
  }

  // ---------------------------------------------------------------- authentication

  /** Logs in, or refreshes the access token; concurrent callers share one attempt. */
  private authenticate(): Promise<void> {
    if (this.authInFlight) return this.authInFlight;
    // Shared by every concurrent call, so no single caller's cancel may abort it.
    this.authInFlight = outsideCallContext(async () => {
      try {
        const refresh = this.tokens?.refresh;
        if (refresh && !expiresSoon(refresh, 0)) {
          const reply = await this.http('/refresh_token', { method: 'POST', body: { refresh }, login: true });
          if (reply.status === 200 && this.takeTokens(reply.text)) return;
        }
        this.tokens = null;
        const reply = await this.http('/login', {
          method: 'POST',
          body: { email: this.credentials.email, password: this.credentials.password },
          login: true,
        });
        if (reply.status === 200 && this.takeTokens(reply.text)) return;
        const detail = describeError(reply.text);
        if (/NO_ACTIVE_ACCOUNT|No active account/i.test(reply.text)) {
          throw new NagramAuthError(
            'Login to nagram.cz was refused: wrong e-mail or password. An account created with Google or Apple sign-in has no password until you set one (nagram.cz → "Zapomenuté heslo").',
          );
        }
        if (/REGISTRATION_NOT_FINISHED/i.test(reply.text)) {
          throw new NagramAuthError('Login to nagram.cz failed: the registration is not finished (verify the e-mail address first).');
        }
        throw new NagramAuthError(`Login to nagram.cz failed (HTTP ${reply.status}): ${detail}`);
      } catch (error) {
        if (error instanceof NagramAuthError || error instanceof NagramTimeoutError || error instanceof NagramThrottledError) throw error;
        throw new NagramAuthError(error instanceof Error ? error.message : String(error), { cause: error });
      }
    }).finally(() => {
      this.authInFlight = null;
    });
    return this.authInFlight;
  }

  private takeTokens(text: string): boolean {
    try {
      const body: unknown = JSON.parse(text);
      if (!isRecord(body) || typeof body['access'] !== 'string') return false;
      // A refresh answers with a rotated refresh token; keep the old one only if none came back.
      const refresh = typeof body['refresh'] === 'string' ? body['refresh'] : this.tokens?.refresh;
      if (!refresh) return false;
      this.tokens = { access: body['access'], refresh };
      const guid = jwtPayload(body['access'])?.['user_guid'];
      if (typeof guid === 'string') this.userGuid = guid;
      return true;
    } catch {
      return false;
    }
  }

  private async accessToken(): Promise<string> {
    if (!this.tokens || expiresSoon(this.tokens.access)) await this.authenticate();
    if (!this.tokens) throw new NagramAuthError('Not logged in to nagram.cz.');
    return this.tokens.access;
  }

  private async me(): Promise<string> {
    await this.accessToken();
    if (!this.userGuid) throw new NagramAuthError('The site did not say which account is logged in.');
    return this.userGuid;
  }

  /**
   * An authenticated request. Returns the status and parsed JSON (null for an
   * empty body) instead of throwing, so callers can treat 404 as "empty".
   * Anything else that is not 2xx is turned into an error by `ok`.
   */
  private async send(path: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; json: unknown; text: string }> {
    let token = await this.accessToken();
    let reply = await this.http(path, { ...init, token });
    if (reply.status === 401) {
      // The token was rejected (revoked, or clock skew): get a new one once. If another call
      // already replaced it while this request was in flight, retry on that instead.
      if (this.tokens?.access === token) {
        this.tokens = null;
        await this.authenticate();
      } else await this.authInFlight;
      token = await this.accessToken();
      reply = await this.http(path, { ...init, token });
      if (reply.status === 401) throw new NagramAuthError(`${path.split('?')[0]}: still unauthenticated after logging in again.`);
    }
    let json: unknown = null;
    if (reply.text.trim() !== '') {
      try {
        json = JSON.parse(reply.text);
      } catch {
        if (reply.status >= 200 && reply.status < 300) throw new NagramError(`${path.split('?')[0]}: expected JSON, got ${reply.text.slice(0, 120)}`);
      }
    }
    return { status: reply.status, json, text: reply.text };
  }

  /** Like `send`, but any non-2xx status becomes an error (except those in `allow`). */
  private async ok(path: string, init: { method?: string; body?: unknown } = {}, allow: number[] = []): Promise<{ status: number; json: unknown }> {
    // Anything but a read may change a day: forget the cached past days (even if the request fails, it may have landed).
    if (init.method && init.method !== 'GET') {
      this.dayCache.clear();
      this.generation += 1;
    }
    const r = await this.send(path, init);
    if ((r.status >= 200 && r.status < 300) || allow.includes(r.status)) return r;
    const where = path.split('?')[0];
    if (r.status === 403) {
      throw new NagramError(`${where}: not permitted (HTTP 403). This usually means the feature needs a NaGram Premium subscription.`);
    }
    throw new NagramError(`${where}: HTTP ${r.status} — ${describeError(r.text) || 'no details'}`);
  }

  private async list(path: string): Promise<{ results: Array<Record<string, unknown>>; count: number }> {
    const { json } = await this.ok(path);
    if (!isRecord(json) || !Array.isArray(json['results'])) throw new NagramError(`${path.split('?')[0]}: expected a list of results`);
    const results = json['results'].filter(isRecord);
    return { results, count: num(json['count']) ?? results.length };
  }

  // ================================================================= foods

  /** Full-text search of the food database (accent- and case-insensitive); a barcode resolves to the product. */
  async searchFoods(query: string, limit = 10): Promise<Page<Food>> {
    const q = query.trim();
    if (EAN.test(q)) {
      const found = await this.findByBarcode(q);
      return { items: found.slice(0, limit), total: found.length };
    }
    const normalised = normalizeText(q);
    if (normalised === '') throw new NagramError('Give a food name to search for.');
    // The site ignores limit/offset here and returns up to 30 hits; we cut the list ourselves.
    const { results, count } = await this.list(`/ingredient?search=${encodeURIComponent(normalised)}`);
    return { items: dedupe(results.map(parseFood)).slice(0, limit), total: count };
  }

  async findByBarcode(ean: string): Promise<Food[]> {
    if (!EAN.test(ean)) throw new NagramError('A barcode is 8, 12, 13 or 14 digits.');
    const r = await this.ok(`/ingredient_short/${ean}/all`, {}, [404]);
    if (r.status === 404 || !Array.isArray(r.json)) return [];
    return dedupe(r.json.filter(isRecord).map(parseFood));
  }

  /** One food by id (a catalogue food or one of the user's own). */
  async getFood(foodId: string): Promise<Food> {
    assertUuid(foodId, 'food_id');
    const { results } = await this.list(`/ingredient?guid=${foodId}&limit=1`);
    const food = results.map(parseFood).find((f): f is Food => f !== null && f.food_id === foodId);
    if (!food) throw new NagramError(`Unknown food id ${foodId}. Get ids from search_food or list_my_foods.`);
    return food;
  }

  async listFavoriteFoods(query: string | undefined, limit: number, offset: number): Promise<Page<Food>> {
    // The favourites list cannot be searched on the site, so it is read whole (it is short) and filtered here.
    const all: Food[] = [];
    let total = 0;
    for (let page = 0; page < 10; page++) {
      const { results, count } = await this.list(`/favorite_ingredients?limit=100&offset=${page * 100}`);
      total = count;
      all.push(...results.map(parseFood).filter((f): f is Food => f !== null));
      if (all.length >= count || results.length === 0) break;
    }
    const q = query ? normalizeText(query) : '';
    const hits = q ? all.filter(f => normalizeText(f.name).includes(q)) : all;
    return { items: hits.slice(offset, offset + limit), total: hits.length };
  }

  async listOwnFoods(query: string | undefined, limit: number, offset: number): Promise<Page<Food>> {
    const q = query ? `&search=${encodeURIComponent(normalizeText(query))}` : '';
    // The site refuses a page larger than about 25 ("You cannot override the limit"), so read it in pages.
    const items: Food[] = [];
    let total = 0;
    let fetched = 0;
    while (items.length < limit) {
      const size = Math.min(25, limit - items.length);
      const { results, count } = await this.list(`/ingredient/personal?limit=${size}&offset=${offset + fetched}${q}`);
      total = count;
      fetched += results.length;
      items.push(...results.map(parseFood).filter((f): f is Food => f !== null).map(f => ({ ...f, is_own: true })));
      if (results.length < size || offset + fetched >= count) break;
    }
    return { items, total };
  }

  /** Foods and recipes the user logged most recently, newest first. */
  async listRecentFoods(limit: number, offset: number): Promise<Page<Food>> {
    const { results, count } = await this.list(`/last_added_all?offset=${offset}`);
    // The list mixes foods and recipes; recipes carry `calories_in_total` and are left to list_my_recipes.
    const foods = results.filter(r => !('calories_in_total' in r)).map(parseFood).filter((f): f is Food => f !== null);
    return { items: foods.slice(0, limit), total: count };
  }

  async setFavoriteFood(foodId: string, favorite: boolean): Promise<void> {
    assertUuid(foodId, 'food_id');
    await this.ok('/user/toggle_favorite_ingredient', { method: 'POST', body: { ingredient: foodId, add: favorite } });
  }

  /**
   * Creates one of the user's own foods. Nutrition is per 100 g / 100 ml / 1 piece.
   * It is stored on the site (visible to this account only, status "Pending"), so
   * an existing own food with the same name and the same figures is reused.
   */
  async createOwnFood(input: OwnFoodInput): Promise<{ food: Food; reused: boolean }> {
    const name = input.name.trim();
    if (name === '') throw new NagramError('Give the food a name.');
    // The site refuses more than one decimal place in any figure (HTTP 400), so the figures are rounded to 0.1 first.
    const r1 = (v: number | null | undefined): number | null => (v === null || v === undefined ? null : Math.round(v * 10) / 10);
    const existing = await this.listOwnFoods(name, 50, 0);
    // The site stores and returns figures rounded to one decimal, so compare in that form; fields the
    // caller did not give count as "unknown" on both sides.
    const same = existing.items.find(
      f =>
        normalizeText(f.name) === normalizeText(name) &&
        f.unit === input.unit &&
        r1(f.nutrients.kcal) === r1(input.kcal) &&
        r1(f.nutrients.protein) === r1(input.protein) &&
        r1(f.nutrients.carbohydrates) === r1(input.carbohydrates) &&
        r1(f.nutrients.fat) === r1(input.fat) &&
        (r1(f.nutrients.fiber) ?? 0) === (r1(input.fiber) ?? 0) &&
        r1(f.nutrients.sugars) === r1(input.sugars) &&
        r1(f.nutrients.saturated_fat) === r1(input.saturated_fat) &&
        r1(f.nutrients.salt) === r1(input.salt) &&
        r1(f.portion_size) === r1(input.portion_size),
    );
    if (same) return { food: same, reused: true };
    const { json } = await this.ok('/ingredient', {
      method: 'POST',
      body: {
        name,
        weight_units: UNIT_TO_SITE[input.unit],
        package_size: input.package_size ?? null,
        portion_size: r1(input.portion_size),
        amount: input.unit === 'piece' ? 1 : 100,
        from_source: 'user',
        barcodes: [],
        calories: r1(input.kcal),
        protein: r1(input.protein),
        carbohydrates: r1(input.carbohydrates),
        fat: r1(input.fat),
        // The site refuses an unknown fibre value but accepts unknown sugars, saturated fat and salt.
        fiber: r1(input.fiber) ?? 0,
        sugars: r1(input.sugars),
        saturated_fats: r1(input.saturated_fat),
        salt: r1(input.salt),
      },
    });
    const food = isRecord(json) ? parseFood(json) : null;
    if (!food) throw new NagramError('The site created the food but sent no usable answer; find it with list_my_foods (source "own").');
    return { food: { ...food, is_own: true }, reused: false };
  }

  /**
   * Deletes one of the user's own foods. Not exposed as a tool (the site may drop
   * diary lines that use it); the live smoke script uses it to clean up after itself.
   */
  async deleteOwnFood(foodId: string): Promise<void> {
    assertUuid(foodId, 'food_id');
    // The detail route answers only for the account's own foods; a catalogue food is a 404.
    const detail = await this.ok(`/ingredient/${foodId}`, {}, [404]);
    if (detail.status === 404) throw new NagramError('Only your own foods can be deleted.');
    await this.ok(`/ingredient/${foodId}`, { method: 'DELETE' });
  }

  // ================================================================= recipes

  /**
   * The public catalogue: by name, by the site's filters (calories, time, diet, order, foods...), or both.
   * `offset` pages through the matches.
   */
  async searchRecipes(query: string | undefined, limit = 10, opts: { offset?: number; filter?: RecipeFilter } = {}): Promise<Page<RecipeSummary>> {
    const normalised = normalizeText(query ?? '');
    const filter = opts.filter ?? {};
    if (normalised === '' && isEmptyFilter(filter)) throw new NagramError('Give a recipe name to search for, or at least one filter.');
    const q = filterToQuery(filter);
    if (normalised !== '') q.set('search', normalised);
    q.set('limit', String(limit));
    if (opts.offset) q.set('offset', String(opts.offset));
    q.set('status', 'Approved');
    const { results, count } = await this.list(`/recipe?${q.toString()}`);
    return { items: results.map(parseRecipeSummary).filter((r): r is RecipeSummary => r !== null).slice(0, limit), total: count };
  }

  /** The user's saved filters ("Filtry"): named sets of the recipe search criteria. */
  async listRecipeFilters(): Promise<SavedFilter[]> {
    return (await this.rawRecipeFilters()).map(r => parseSavedFilter(r)).filter((f): f is SavedFilter => f !== null);
  }

  private async rawRecipeFilters(): Promise<Array<Record<string, unknown>>> {
    // Only the filters are read out of the profile; the rest of it (address, birth date...) never leaves this method.
    const { json } = await this.ok(`/user/${await this.me()}`);
    return isRecord(json) && Array.isArray(json['filters']) ? json['filters'].filter(isRecord) : [];
  }

  /** A saved filter by id or exact name (case-insensitive). */
  async getRecipeFilter(idOrName: string): Promise<SavedFilter> {
    const key = idOrName.trim();
    const all = await this.listRecipeFilters();
    const byName = all.filter(f => f.name.toLowerCase() === key.toLowerCase());
    if (byName.length > 1 && !all.some(f => f.filter_id === key)) throw new NagramError(`${byName.length} saved filters are named "${key}". Use the filter_id from list_recipe_filters.`);
    const found = all.find(f => f.filter_id === key) ?? byName[0];
    if (!found) throw new NagramError(`No saved filter "${key}". Get the ids and names from list_recipe_filters.`);
    return found;
  }

  /**
   * Saves a named filter, or with `filterId` replaces the criteria (and optionally the name) of one; foods the site's own
   * form saved in it stay. The site keeps a filter as the state of its form, so ranges stay inside the form's sliders.
   */
  async saveRecipeFilter(input: { name?: string; criteria: RecipeFilter; filterId?: string }): Promise<SavedFilter> {
    const me = await this.me();
    const raw = await this.rawRecipeFilters();
    const wanted = input.filterId?.trim();
    const existingRaw = wanted ? raw.find(r => r['guid'] === wanted) : undefined;
    if (wanted && !existingRaw) throw new NagramError(`No saved filter ${wanted}. Get the ids from list_recipe_filters.`);
    const name = (input.name ?? (existingRaw ? String(existingRaw['name']) : '')).trim();
    if (name === '') throw new NagramError('Give the filter a name.');
    if (raw.some(r => r !== existingRaw && String(r['name']).toLowerCase() === name.toLowerCase())) throw new NagramError(`A filter named "${name}" exists already. Change it with its filter_id, or pick another name.`);
    // Foods the site's own form saved stay as they are: this client cannot build their records.
    // Only a name given for an existing filter: a rename, the criteria stay (foods are kept as they are below).
    const existing = existingRaw && isEmptyFilter(input.criteria) ? parseSavedFilter(existingRaw)?.criteria : undefined;
    const own: RecipeFilter = existing ? { ...existing, must_ingredients: undefined, pantry_ingredients: undefined, exclude_ingredients: undefined } : { ...input.criteria };
    if (own.must_ingredients?.length || own.pantry_ingredients?.length || own.exclude_ingredients?.length) throw new NagramError('A saved filter cannot hold foods: use them in search_recipes directly.');
    const body = filterToStored(name, own, me);
    if (existingRaw) for (const k of ['must_ingredients', 'pantry_ingredients', 'exclude_ingredients']) body[k] = existingRaw[k] ?? [];
    const reply = await this.ok(existingRaw ? `/user_filter/${String(existingRaw['guid'])}` : '/user_filter', { method: existingRaw ? 'PATCH' : 'POST', body });
    const saved = parseSavedFilter(reply.json);
    if (!saved) throw new NagramError('The site saved the filter but sent no usable answer; check it with list_recipe_filters.');
    return saved;
  }

  async deleteRecipeFilter(idOrName: string): Promise<SavedFilter> {
    const found = await this.getRecipeFilter(idOrName);
    await this.ok(`/user_filter/${found.filter_id}`, { method: 'DELETE' });
    return found;
  }

  /** The recipes the user saved a modification of ("Modifikované recepty"), newest first. */
  async listModifiedRecipes(limit: number, offset: number): Promise<Page<ModifiedRecipe>> {
    const { results, count } = await this.list(`/recipe_modified?limit=${limit}&offset=${offset}`);
    return { items: results.map(parseModifiedRecipe).filter((r): r is ModifiedRecipe => r !== null), total: count };
  }

  async listFavoriteRecipes(limit: number, offset: number): Promise<Page<RecipeSummary>> {
    const { results, count } = await this.list(`/recipe/favorites?limit=${limit}&offset=${offset}`);
    return { items: results.map(parseRecipeSummary).filter((r): r is RecipeSummary => r !== null), total: count };
  }

  /** A recipe by id or slug. */
  async getRecipe(idOrSlug: string): Promise<Recipe> {
    const key = idOrSlug.trim();
    if (!UUID.test(key) && !/^[a-z0-9-]+$/.test(key)) throw new NagramError('A recipe is identified by its id or its slug (as returned by search_recipes).');
    const r = await this.ok(`/recipe/${encodeURIComponent(key)}`, {}, [404]);
    const recipe = r.status === 200 && isRecord(r.json) ? parseRecipe(r.json) : null;
    if (!recipe) throw new NagramError(`Unknown recipe "${key}". Get ids and slugs from search_recipes.`);
    return recipe;
  }

  /** The recipes the user created ("Mnou vytvořené"), newest first, whatever their status. */
  async listMyRecipes(limit: number, offset: number): Promise<Page<RecipeSummary>> {
    const { results, count } = await this.list(`/recipe?creator=${await this.me()}&limit=${limit}&offset=${offset}`);
    return { items: results.map(parseRecipeSummary).filter((r): r is RecipeSummary => r !== null), total: count };
  }

  /** One of the user's own recipes by id or slug; anything else (a catalogue recipe) is refused. */
  private async ownRecipe(idOrSlug: string): Promise<RecipeSummary> {
    const key = idOrSlug.trim();
    for (let offset = 0; offset < 500; offset += 50) {
      const page = await this.listMyRecipes(50, offset);
      const found = page.items.find(r => r.recipe_id === key || r.slug === key);
      if (found) return found;
      if (offset + 50 >= page.total) break;
    }
    throw new NagramError(`"${key}" is not one of your own recipes. Get ids from list_my_recipes (catalogue recipes cannot be changed).`);
  }

  /** Validates the foods of a recipe and returns them with the quantity of the WHOLE recipe, the way the site's form sends it. */
  private async recipeIngredients(items: Array<{ foodId: string } & Quantity>): Promise<Array<{ ingredient: string; amount: string; count_macros: boolean; segment: string }>> {
    if (items.length === 0) throw new NagramError('A recipe needs at least one ingredient.');
    if (items.length > 40) throw new NagramError('At most 40 ingredients per recipe.');
    const out: Array<{ ingredient: string; amount: string; count_macros: boolean; segment: string }> = [];
    for (const item of items) {
      const food = await this.getFood(item.foodId);
      const amount = this.resolveAmount(food, item);
      out.push({ ingredient: food.food_id, amount: amount.toFixed(2), count_macros: true, segment: 'Main' });
    }
    return out;
  }

  /** The steps object the site stores: step 0 is the standing note about the portion count, the cooking steps follow. */
  private recipeSteps(portions: number, steps: string[]): Record<string, { step_title: string; step_text: string }> {
    const clean = steps.map(t => t.trim()).filter(t => t !== '');
    if (clean.length === 0) throw new NagramError('A recipe needs at least one step.');
    const out: Record<string, { step_title: string; step_text: string }> = { '0': { step_title: '0. Krok', step_text: `Ideální počet porcí ${portions}.` } };
    // The site accepts a missing title when creating but answers "Incorrect recipe steps format" to a change, so every step gets the app's own "1. Krok" title.
    clean.forEach((text, i) => (out[String(i + 1)] = { step_title: `${i + 1}. Krok`, step_text: text }));
    return out;
  }

  /**
   * Creates one of the user's own recipes. `ingredients` carry the quantity of the WHOLE
   * recipe; the site stores it per portion (the nutrition it reports is per portion too).
   * It starts as "Pending": usable at once, visible to this account only.
   */
  async createRecipe(input: RecipeInput): Promise<Recipe> {
    const name = input.name.trim();
    if (name === '') throw new NagramError('Give the recipe a name.');
    if (!Number.isInteger(input.portions) || input.portions < 1 || input.portions > 100) throw new NagramError('portions must be a whole number from 1 to 100.');
    if (!Number.isInteger(input.timeMinutes) || input.timeMinutes < 1 || input.timeMinutes > 1440) throw new NagramError('time_minutes must be a whole number from 1 to 1440.');
    const body: Record<string, unknown> = {
      name,
      portion_size: input.portions,
      time_minutes: input.timeMinutes,
      ingredients: await this.recipeIngredients(input.ingredients),
      steps: this.recipeSteps(input.portions, input.steps),
    };
    this.addRecipeOptions(body, input);
    if (typeof input.finishedWeightGrams === 'number') body['grams_per_portion'] = this.gramsPerPortion(input.finishedWeightGrams, input.portions);
    const { json } = await this.ok('/recipe', { method: 'POST', body });
    const recipe = isRecord(json) ? parseRecipe(json) : null;
    if (!recipe) throw new NagramError('The site created the recipe but sent no usable answer; check with list_my_recipes.');
    return recipe;
  }

  /** Weight of the whole cooked dish → the weight of one portion, the way the site stores it (4 decimals). */
  private gramsPerPortion(totalGrams: number, portions: number): number {
    if (!(totalGrams > 0) || totalGrams > MAX_GRAMS) throw new NagramError(`finished_weight_g must be greater than 0 and at most ${MAX_GRAMS}.`);
    const perPortion = round(totalGrams / portions, 4);
    if (perPortion === null || perPortion <= 0) throw new NagramError(`finished_weight_g ${totalGrams} is too small for ${portions} portions.`);
    return perPortion;
  }

  private addRecipeOptions(body: Record<string, unknown>, input: Partial<RecipeInput>): void {
    if (input.restingMinutes !== undefined) body['resting_time'] = input.restingMinutes;
    if (input.difficulty !== undefined) body['difficulty'] = input.difficulty;
    if (input.cookingType !== undefined) body['cooking_type'] = input.cookingType;
    if (input.mealTypes !== undefined) body['meal_types'] = input.mealTypes;
    if (input.noSideDish !== undefined) body['no_side_dish'] = input.noSideDish;
  }

  /**
   * Changes one of the user's own recipes. Name, time and steps change on their own; the
   * ingredients and the portion count go together (the site stores per-portion quantities,
   * so a new portion count only means something next to the quantities for the whole recipe).
   */
  async updateRecipe(idOrSlug: string, input: Partial<RecipeInput>): Promise<Recipe> {
    const own = await this.ownRecipe(idOrSlug);
    const current = await this.getRecipe(own.slug);
    if ((input.ingredients === undefined) !== (input.portions === undefined)) {
      throw new NagramError('Give ingredients and portions together (the quantities are for the whole recipe, so a new portion count needs them), or neither.');
    }
    if (Object.keys(input).filter(k => input[k as keyof RecipeInput] !== undefined).length === 0) throw new NagramError('Nothing to change.');
    const portions = input.portions ?? current.ideal_portions ?? 1;
    if (!Number.isInteger(portions) || portions < 1 || portions > 100) throw new NagramError('portions must be a whole number from 1 to 100.');
    const ingredients = input.ingredients
      ? await this.recipeIngredients(input.ingredients)
      : current.ingredients.map(i => ({
          ingredient: i.food_id ?? '',
          amount: ((i.amount ?? 0) * portions).toFixed(2),
          count_macros: i.counted,
          segment: 'Main',
        }));
    if (ingredients.some(i => i.ingredient === '')) throw new NagramError('The recipe has an ingredient the site did not identify; change it in the app.');
    const steps = input.steps ?? current.steps;
    const body: Record<string, unknown> = {
      name: input.name?.trim() || current.name,
      portion_size: portions,
      time_minutes: input.timeMinutes ?? current.time_minutes ?? 1,
      ingredients,
      steps: this.recipeSteps(portions, steps),
    };
    this.addRecipeOptions(body, input);
    // The site keeps the weight of a portion when it is left out. New quantities for a different portion count would then change the whole dish's weight,
    // so unless a weight is given the weight of the whole dish stays as it was.
    if (input.finishedWeightGrams === null) body['grams_per_portion'] = null;
    else if (typeof input.finishedWeightGrams === 'number') body['grams_per_portion'] = this.gramsPerPortion(input.finishedWeightGrams, portions);
    else if (current.grams_per_portion !== null && current.ideal_portions !== null && portions !== current.ideal_portions) body['grams_per_portion'] = this.gramsPerPortion(current.grams_per_portion * current.ideal_portions, portions);
    const { json } = await this.ok(`/recipe/${own.slug}`, { method: 'PATCH', body });
    const recipe = isRecord(json) ? parseRecipe(json) : null;
    if (!recipe) throw new NagramError('The site changed the recipe but sent no usable answer; check with get_recipe.');
    return recipe;
  }

  /** Deletes one of the user's own recipes; lines already logged from it stay in the diary (verified). */
  async deleteRecipe(idOrSlug: string): Promise<{ name: string }> {
    const own = await this.ownRecipe(idOrSlug);
    await this.ok(`/recipe/${own.recipe_id}`, { method: 'DELETE' });
    return { name: own.name };
  }

  async setFavoriteRecipe(recipeId: string, favorite: boolean): Promise<void> {
    assertUuid(recipeId, 'recipe_id');
    // The answer is the whole user record (e-mail included); it is deliberately dropped.
    await this.ok(`/user/${await this.me()}/favorites`, { method: 'POST', body: { favorites: [recipeId], add: favorite } });
  }

  // ================================================================= diary: reading

  /**
   * One day. An empty day is a normal answer (the site sends 404 with a stub).
   * `fresh` skips the cache of past days; reads that confirm a write use it.
   */
  async getDay(date: string, options: { fresh?: boolean } = {}): Promise<DiaryDay> {
    assertCalendarDate(date);
    const cacheable = date < todayPrague();
    if (cacheable && !options.fresh) {
      const hit = this.dayCache.get(date);
      if (hit && Date.now() - hit.at < NagramClient.CACHE_TTL_MS) return hit.day;
    }
    const generation = this.generation;
    const r = await this.ok(`/meal_day/${date}`, {}, [404]);
    const day = parseDay(date, r.json, r.status === 200);
    if (cacheable && generation === this.generation) this.dayCache.set(date, { at: Date.now(), day });
    return day;
  }

  /**
   * A day with its goals filled in: an empty day has none of its own (the site's stub carries no
   * goals), so the account's default goals - what a new day starts from - stand in for it.
   */
  async getDayWithGoals(date: string): Promise<{ day: DiaryDay; goals_source: 'day' | 'default' | 'none' }> {
    const day = await this.getDay(date);
    if (day.goals) return { day, goals_source: 'day' };
    const { default_goals } = await this.getProfileGoals();
    return { day: { ...day, goals: default_goals }, goals_source: default_goals ? 'default' : 'none' };
  }

  /** Days of a range that have at least one meal, from the site's month listing (one request per month). */
  async listFilledDays(from: string, to: string): Promise<Set<string>> {
    const filled = new Set<string>();
    for (const { year, month } of monthsBetween(from, to)) {
      const { results } = await this.list(`/meal_day?meals=true&year=${year}&month=${month}`);
      for (const r of results) {
        const date = typeof r['date'] === 'string' ? r['date'] : null;
        if (date && date >= from && date <= to && Array.isArray(r['meals']) && r['meals'].length > 0) filled.add(date);
      }
    }
    return filled;
  }

  /**
   * Every day from `from` to `to`, both included, one outcome per day. Only days
   * the month listing reports as filled are fetched, so a long range of mostly
   * empty days costs few requests. One failed day does not lose the others;
   * a login or timeout failure stops the whole range.
   */
  async getDays(from: string, to: string, maxDays = MAX_RANGE_DAYS): Promise<DayOutcome[]> {
    assertCalendarDate(from);
    assertCalendarDate(to);
    assertRange(from, to, maxDays);
    const filled = await this.listFilledDays(from, to);
    const outcomes: DayOutcome[] = [];
    for (const date of enumerateDays(from, to)) {
      if (!filled.has(date)) {
        outcomes.push({ date, status: 'empty' });
        continue;
      }
      try {
        const day = await this.getDay(date);
        outcomes.push(day.meals.some(m => m.entries.length > 0) ? { date, status: 'filled', day } : { date, status: 'empty' });
      } catch (error) {
        if (isFatal(error)) throw error;
        outcomes.push({ date, status: 'error', error: error instanceof Error ? error.message : String(error) });
      }
    }
    return outcomes;
  }

  /** The site's own daily totals for up to 90 days up to and including `to` (Premium). */
  async getStats(days: number, to: string): Promise<{ days: StatsDay[]; weights: Array<{ date: string; kg: number }> }> {
    assertCalendarDate(to);
    if (!Number.isInteger(days) || days < 1 || days > MAX_STATS_DAYS) throw new NagramError(`days must be 1–${MAX_STATS_DAYS}.`);
    const { json } = await this.ok(`/weight_trend/${await this.me()}?days=${days}&to=${to}`);
    return parseStats(json);
  }

  /** Body measurements recorded between `from` and `to` (one request per month). */
  async getBodyRecords(from: string, to: string): Promise<BodyRecord[]> {
    assertCalendarDate(from);
    assertCalendarDate(to);
    assertRange(from, to, MAX_BODY_DAYS);
    const out: BodyRecord[] = [];
    for (const { year, month } of monthsBetween(from, to)) {
      const { results } = await this.list(`/body_composition?year=${year}&month=${month}`);
      for (const r of results) {
        const rec = parseBody(r);
        if (rec && rec.date >= from && rec.date <= to) out.push(rec);
      }
    }
    return out.sort((a, b) => a.date.localeCompare(b.date));
  }

  /** The signed-in account's goals, activity level and plan. Personal fields (e-mail, address, birth date) are never read out. */
  async getProfileGoals(): Promise<{
    goal: string | null;
    activity_multiplier: number | null;
    height_cm: number | null;
    sex: string | null;
    default_goals: Goals | null;
    plan: { name: string | null; expires: string | null; active: boolean } | null;
  }> {
    const { json } = await this.ok(`/user/${await this.me()}`);
    if (!isRecord(json)) throw new NagramError('The site sent no profile.');
    const premium = isRecord(json['premium']) ? json['premium'] : null;
    const expires = premium && typeof premium['expiry_date'] === 'string' ? premium['expiry_date'] : null;
    const plan = premium && isRecord(premium['plan']) && typeof premium['plan']['name'] === 'string' ? premium['plan']['name'] : null;
    return {
      goal: typeof json['nutrition_goal'] === 'string' ? json['nutrition_goal'] : null,
      activity_multiplier: num(json['bmr_multiplier']),
      height_cm: num(json['height']),
      sex: typeof json['sex'] === 'string' ? json['sex'] : null,
      default_goals: premium ? parseGoals(premium) : null,
      plan: premium ? { name: plan, expires, active: expires !== null && new Date(expires).getTime() > Date.now() } : null,
    };
  }

  async listSavedMeals(limit: number, offset: number): Promise<Page<SavedMeal>> {
    const { results, count } = await this.list(`/meal/saved_user_meals?limit=${limit}&offset=${offset}`);
    return { items: results.map(parseSavedMeal).filter((m): m is SavedMeal => m !== null), total: count };
  }

  // ================================================================= diary: writing

  /** The meal slot of a type on a day, created when it does not exist yet. */
  async ensureMeal(date: string, mealType: MealType, day?: DiaryDay): Promise<{ mealId: string; created: boolean }> {
    const current = day ?? (await this.getDay(date, { fresh: true }));
    const meal = current.meals.find(m => m.meal_type === mealType);
    if (meal) return { mealId: meal.meal_id, created: false };
    const { json } = await this.ok('/meal', { method: 'POST', body: { meal_type: mealType, date } });
    const id = isRecord(json) && typeof json['guid'] === 'string' ? json['guid'] : null;
    if (!id) throw new NagramError('The site created the meal but did not say its id; check the day with get_day.');
    return { mealId: id, created: true };
  }

  /** A quantity of a food in the food's own unit, from `amount`, default `portions` or a named `serving`. */
  private resolveAmount(food: Food, input: Quantity): number {
    const { amount, unit, portions, serving, count } = input;
    if ([amount, portions, serving].filter(v => v !== undefined).length !== 1) throw new NagramError('Give either amount (with unit), portions or serving (with count): exactly one of them.');
    if (count !== undefined && serving === undefined) throw new NagramError('count goes with serving: say which serving it counts, or give amount or portions.');
    if (serving !== undefined) {
      const found = food.servings.find(s => s.serving === serving);
      if (!found) {
        const known = food.servings.map(s => `${s.serving} (${s.name}, ${s.amount} ${food.unit})`).join(', ');
        throw new NagramError(`"${food.name}" has no serving "${serving}". ${known ? `It has: ${known}.` : `The site knows no servings for it; give amount in ${food.unit}.`}`);
      }
      const n = count ?? 1;
      // One decimal, as the app rounds a quantity.
      const total = Math.round(n * found.amount * 10) / 10;
      if (!(total > 0)) throw new NagramError('count must be greater than 0.');
      return total;
    }
    if (portions !== undefined) {
      if (!(portions > 0)) throw new NagramError('portions must be greater than 0.');
      if (food.portion_size === null || !(food.portion_size > 0)) {
        throw new NagramError(`"${food.name}" has no default portion on the site; give amount in ${food.unit} instead.`);
      }
      return Math.round(portions * food.portion_size * 100) / 100;
    }
    if (amount === undefined || !(amount > 0)) throw new NagramError('amount must be greater than 0.');
    if (unit === undefined) throw new NagramError(`Say which unit the amount is in: "${food.name}" is measured in ${food.unit}.`);
    if (unit !== food.unit) {
      throw new NagramError(
        `"${food.name}" is measured in ${food.unit}, not ${unit} — the amount ${amount} would be read as ${amount} ${food.unit}. ` +
          `Give the amount in ${food.unit}${food.portion_size !== null ? ` (one portion is ${food.portion_size} ${food.unit}, or use portions)` : ''}.`,
      );
    }
    return amount;
  }

  /** Said after a write that used a serving whose size the site is not sure of. */
  private servingWarnings(food: Food, input: Quantity): string[] {
    const used = food.servings.find(s => s.serving === input.serving);
    return used?.estimate ? [`The size of one "${used.name}" of "${food.name}" (${used.amount} ${food.unit}) is only an estimate on the site; correct it with amount if the user knows better.`] : [];
  }

  async logFood(input: { foodId: string; date: string; mealType: MealType } & Quantity): Promise<LogResult> {
    assertCalendarDate(input.date);
    const food = await this.getFood(input.foodId);
    const amount = this.resolveAmount(food, input);
    const { mealId, created } = await this.ensureMeal(input.date, input.mealType);
    let json: unknown;
    try {
      ({ json } = await this.ok('/meal_ingredient', { method: 'POST', body: { meal: mealId, ingredient: food.food_id, amount } }));
    } catch (error) {
      if (created) await this.deleteMealQuietly(mealId);
      throw error;
    }
    const entry = isRecord(json) ? parseFoodEntry(json) : null;
    if (!entry) throw new NagramError('The site accepted the entry but sent no usable answer; check the day with get_day before logging again.');
    const warnings = [...this.servingWarnings(food, input), ...(await this.mirrorDrinks(input.date, [entry]))];
    return { date: input.date, meal_type: input.mealType, meal_id: mealId, created_meal: created, entry, warnings };
  }

  /**
   * Logs a recipe by portions OR by grams of the finished dish (not both). The site only takes
   * portions, so grams are converted with the weight of one portion (recipeWeight) and the whole
   * grams are kept as the line's label, which is what the diary then shows.
   */
  async logRecipe(input: { recipe: string; portions?: number; grams?: number; date: string; mealType: MealType }): Promise<LogResult> {
    assertCalendarDate(input.date);
    if (input.portions !== undefined && input.grams !== undefined) throw new NagramError('Give portions or grams, not both.');
    if (input.portions === undefined && input.grams === undefined) throw new NagramError('Say how much: portions or grams.');
    if (input.portions !== undefined && !(input.portions > 0)) throw new NagramError('portions must be greater than 0.');
    const recipe = await this.getRecipe(input.recipe);
    const body: Record<string, unknown> = { recipe: recipe.recipe_id };
    const warnings: string[] = [];
    if (input.grams !== undefined) {
      const { portions, label, weight } = await this.convertGrams(recipe, input.grams);
      body['portion_size'] = portions;
      body['in_cooked_grams'] = label;
      if (weight.source === 'estimated') warnings.push(`One portion of this recipe is estimated at ${weight.grams_per_portion} g (no finished weight is set on it), so ${input.grams} g became ${portions} portions. ${weight.notes.slice(1).join(' ')}`.trim());
    } else {
      body['portion_size'] = input.portions;
    }
    const { mealId, created } = await this.ensureMeal(input.date, input.mealType);
    body['meal'] = mealId;
    let json: unknown;
    try {
      ({ json } = await this.ok('/meal_recipe', { method: 'POST', body }));
    } catch (error) {
      if (created) await this.deleteMealQuietly(mealId);
      // The site keeps a recipe at most once per meal block.
      if (error instanceof NagramError && /already added/i.test(error.message)) {
        throw new NagramError(`"${recipe.name}" is already in this ${input.mealType} (the site holds a recipe once per meal). Change its quantity with update_diary_entry (entry_id from get_day), or log it under another meal.`);
      }
      throw error;
    }
    const entry = isRecord(json) ? parseRecipeEntry(json) : null;
    if (!entry) throw new NagramError('The site accepted the recipe but sent no usable answer; check the day with get_day before logging again.');
    return { date: input.date, meal_type: input.mealType, meal_id: mealId, created_meal: created, entry, warnings };
  }

  /** The site's cooking-weight factors, or null when they cannot be read (an estimate is then not possible). Concurrent callers share one request. */
  private cookedFactors(): Promise<CookingFactors | null> {
    if (this.cookingFactors && Date.now() - this.cookingFactors.at < 6 * 3_600_000) return Promise.resolve(this.cookingFactors.factors);
    this.factorsInFlight ??= this.fetchCookedFactors().finally(() => {
      this.factorsInFlight = null;
    });
    return this.factorsInFlight;
  }

  private async fetchCookedFactors(): Promise<CookingFactors | null> {
    let factors: CookingFactors | null = null;
    try {
      const { json } = await this.ok('/tag');
      const raw = isRecord(json) && isRecord(json['cooked_weight_factors']) ? json['cooked_weight_factors'] : null;
      if (raw) {
        factors = {};
        for (const [category, value] of Object.entries(raw)) {
          const factor = num(value);
          if (factor !== null && factor > 0) factors[category] = factor;
        }
      }
    } catch (error) {
      if (isFatal(error)) throw error;
    }
    if (factors !== null) this.cookingFactors = { at: Date.now(), factors };
    return factors;
  }

  /** The weight of a recipe's finished dish (set by its author, else estimated from the ingredients); null when there is none. */
  async weightOf(recipe: RecipeSummary | Recipe): Promise<RecipeWeight | null> {
    if (recipe.grams_per_portion !== null) return recipeWeight(recipe, null);
    const full: Recipe | null = 'ingredients' in recipe ? recipe : await this.getRecipe(recipe.slug).catch(error => (isFatal(error) ? Promise.reject(error) : null));
    return full ? recipeWeight(full, await this.cookedFactors()) : null;
  }

  private async convertGrams(recipe: Recipe, grams: number): Promise<{ portions: number; label: number; weight: RecipeWeight }> {
    if (!(grams > 0) || grams > MAX_GRAMS) throw new NagramError(`grams must be greater than 0 and at most ${MAX_GRAMS}.`);
    const weight = await this.weightOf(recipe);
    if (!weight) {
      throw new NagramError(
        `The site has no weight for the finished "${recipe.name}" and it cannot be worked out from the ingredients, so grams cannot be converted. Log portions instead, ` +
          'or set the weight of the whole cooked dish on an own recipe (update_my_recipe finished_weight_g).',
      );
    }
    try {
      return { portions: gramsToPortions(grams, weight.grams_per_portion), label: Math.max(1, Math.round(grams)), weight };
    } catch (error) {
      throw new NagramError(error instanceof RangeError ? error.message : errorMessage(error));
    }
  }

  /** Finds a diary line on a day, with the meal it sits in. */
  async findEntry(date: string, entryId: string): Promise<EntryContext> {
    assertUuid(entryId, 'entry_id');
    const day = await this.getDay(date, { fresh: true });
    for (const meal of day.meals) {
      const entry = meal.entries.find(e => e.entry_id === entryId);
      if (entry) return { day, mealId: meal.meal_id, mealType: String(meal.meal_type), entry, mealEntryCount: meal.entries.length };
    }
    throw new NagramError(`No entry ${entryId} on ${date}. Get entry ids from get_day (and mind the date).`);
  }

  /**
   * Changes the quantity of a line and/or moves it to another meal of the same day.
   * A drink's water log follows the new quantity; a meal left empty is removed.
   */
  async updateEntry(input: { date: string; entryId: string; grams?: number; mealType?: MealType } & Quantity): Promise<{ entry: DiaryEntry; moved_to: string | null; warnings: string[] }> {
    assertCalendarDate(input.date);
    const newFoodQuantity = [input.amount, input.portions, input.serving, input.count].some(v => v !== undefined);
    if (!newFoodQuantity && input.grams === undefined && input.mealType === undefined) {
      throw new NagramError('Nothing to change: give a new amount, portions, serving or grams, a different meal_type, or both.');
    }
    const ctx = await this.findEntry(input.date, input.entryId);
    const { entry } = ctx;
    const body: Record<string, unknown> = {};
    const warnings: string[] = [];

    // Everything that can be refused is checked before a meal block is created for a move.
    if (entry.kind === 'food') {
      if (input.grams !== undefined) throw new NagramError('grams is for recipe lines. For a food line give amount with unit "g".');
      if (newFoodQuantity) {
        const food = await this.getFood(entry.item_id);
        body['amount'] = this.resolveAmount(food, input);
        warnings.push(...this.servingWarnings(food, input));
      }
    } else if (input.serving !== undefined || input.count !== undefined) {
      throw new NagramError('serving and count are for food lines. For a recipe line give portions or grams.');
    } else if (input.amount !== undefined || input.portions !== undefined || input.grams !== undefined) {
      if ([input.amount, input.portions, input.grams].filter(v => v !== undefined).length > 1) throw new NagramError('Give portions or grams, not both (amount means portions for a recipe line).');
      const quantity = entryQuantity(entry);
      if (input.grams !== undefined) {
        if (!(input.grams > 0) || input.grams > MAX_GRAMS) throw new NagramError(`grams must be greater than 0 and at most ${MAX_GRAMS}.`);
        // The weight of one portion: what the line itself says, else the recipe's.
        let perPortion = quantity?.grams_per_portion ?? null;
        let estimated = false;
        if (perPortion === null && entry.recipe?.is_modification !== true) {
          const weight = await this.weightOf(await this.getRecipe(entry.item_id));
          perPortion = weight?.grams_per_portion ?? null;
          estimated = weight?.source === 'estimated';
        }
        if (perPortion === null) {
          throw new NagramError(
            `The site has no weight for the finished "${entry.name}" and it cannot be worked out from its ingredients (it may be a modified recipe), so grams cannot be converted. Give portions instead.`,
          );
        }
        try {
          body['portion_size'] = gramsToPortions(input.grams, perPortion);
        } catch (error) {
          throw new NagramError(error instanceof RangeError ? error.message : errorMessage(error));
        }
        body['in_cooked_grams'] = Math.max(1, Math.round(input.grams));
        if (estimated) warnings.push(`One portion of this recipe is estimated at ${perPortion} g (no finished weight is set on it).`);
      } else {
        const portions = input.portions ?? input.amount;
        if (portions === undefined || !(portions > 0)) throw new NagramError('portions must be greater than 0.');
        body['portion_size'] = portions;
        // A line written in grams keeps its gram label in step with the new portions; with no known portion weight the stale label is dropped.
        if (quantity?.logged_in === 'grams') body['in_cooked_grams'] = quantity.grams_per_portion !== null ? Math.max(1, portionsToGrams(portions, quantity.grams_per_portion)) : null;
      }
    }

    let targetMeal = ctx.mealId;
    let createdMeal = false;
    if (input.mealType !== undefined && input.mealType !== ctx.mealType) {
      const ensured = await this.ensureMeal(input.date, input.mealType, ctx.day);
      targetMeal = ensured.mealId;
      createdMeal = ensured.created;
    }
    body['meal'] = targetMeal;

    const route = entry.kind === 'food' ? 'meal_ingredient' : 'meal_recipe';
    let json: unknown;
    try {
      ({ json } = await this.ok(`/${route}/${entry.entry_id}`, { method: 'PATCH', body }));
    } catch (error) {
      if (createdMeal) await this.deleteMealQuietly(targetMeal);
      throw error;
    }
    const updated = isRecord(json) ? (entry.kind === 'food' ? parseFoodEntry(json) : parseRecipeEntry(json)) : null;
    if (!updated) throw new NagramError('The site accepted the change but sent no usable answer; check the day with get_day.');

    if (targetMeal !== ctx.mealId && ctx.mealEntryCount === 1) await this.deleteMealQuietly(ctx.mealId);
    if (entry.kind === 'food' && body['amount'] !== undefined) warnings.push(...(await this.updateMirror(ctx.day, updated)));
    return { entry: updated, moved_to: targetMeal !== ctx.mealId ? (input.mealType ?? null) : null, warnings };
  }

  /** Deletes one line, its water log (for a drink) and the meal if it was the last line. Confirms by re-reading the day. */
  async deleteEntry(date: string, entryId: string): Promise<{ deleted: DiaryEntry; remaining_entries: number; warnings: string[] }> {
    assertCalendarDate(date);
    const ctx = await this.findEntry(date, entryId);
    const route = ctx.entry.kind === 'food' ? 'meal_ingredient' : 'meal_recipe';
    await this.ok(`/${route}/${entryId}`, { method: 'DELETE' });
    const warnings: string[] = [];
    if (ctx.entry.kind === 'food') {
      const log = ctx.day.water_logs.find(w => w.entry_id === entryId);
      if (log) {
        try {
          await this.ok(`/water_intake/${log.water_log_id}`, { method: 'DELETE' });
        } catch (error) {
          if (isFatal(error)) throw error;
          warnings.push(`The line was deleted but its water log was not: ${errorMessage(error)}`);
        }
      }
    }
    if (ctx.mealEntryCount === 1) await this.deleteMealQuietly(ctx.mealId);
    const after = await this.getDay(date, { fresh: true });
    if (after.meals.some(m => m.entries.some(e => e.entry_id === entryId))) {
      throw new NagramError(`The site accepted the delete but the entry ${entryId} is still on ${date}.`);
    }
    return { deleted: ctx.entry, remaining_entries: after.meals.reduce((n, m) => n + m.entries.length, 0), warnings };
  }

  /** Deletes a day with everything in it (meals, note, water logs). */
  async deleteDay(date: string): Promise<{ removed_entries: number; removed_water_logs: number }> {
    assertCalendarDate(date);
    const day = await this.getDay(date, { fresh: true });
    const count = day.meals.reduce((n, m) => n + m.entries.length, 0);
    if (!day.exists) return { removed_entries: 0, removed_water_logs: 0 };
    // The site refuses to delete a day that still has water logs of its own ("has logs"), so they go first.
    // (The water logs of drink lines go with the lines.)
    const standalone = day.water_logs.filter(w => w.entry_id === null);
    for (const log of standalone) await this.ok(`/water_intake/${log.water_log_id}`, { method: 'DELETE' }, [404]);
    try {
      await this.ok(`/meal_day/${date}`, { method: 'DELETE' }, [404]);
    } catch (error) {
      if (error instanceof NagramError && /RELATED_LOGS_EXIST|has logs/i.test(error.message)) {
        throw new NagramError(
          `The site will not delete ${date} because it still has logs attached (probably activities synced from a watch or phone). ` +
            'Delete its entries one by one with delete_diary_entry instead.',
          { cause: error },
        );
      }
      throw error;
    }
    return { removed_entries: count, removed_water_logs: standalone.length };
  }

  async setNote(date: string, note: string): Promise<void> {
    assertCalendarDate(date);
    await this.ok('/meal_day/set_note', { method: 'POST', body: { date, note } });
  }

  /**
   * Copies one meal onto another day (or another slot). The copy becomes an
   * additional meal block, unless `replace` is set: then the target day's meal of
   * that type is overwritten by the copy.
   */
  async copyMeal(input: { date: string; mealType: MealType; toDate: string; toMealType: MealType; replace: boolean }): Promise<{ meal_id: string; entries: DiaryEntry[]; replaced: boolean; warnings: string[] }> {
    assertCalendarDate(input.date);
    assertCalendarDate(input.toDate);
    const source = (await this.getDay(input.date, { fresh: true })).meals.find(m => m.meal_type === input.mealType && m.entries.length > 0);
    if (!source) throw new NagramError(`There is no ${input.mealType} with entries on ${input.date}.`);
    const target = await this.getDay(input.toDate, { fresh: true });
    const existing = target.meals.find(m => m.meal_type === input.toMealType);
    if (existing?.meal_id === source.meal_id || (!input.replace && input.toDate === input.date && input.toMealType === input.mealType)) {
      // Copying a meal onto itself would duplicate it (or, with replace, overwrite it with itself); never what is meant.
      throw new NagramError('Source and target are the same meal. Pick another day or meal.');
    }
    const body: Record<string, unknown> = { date: input.toDate, meal_type: input.toMealType };
    const overwrite = input.replace && existing ? existing.meal_id : null;
    if (overwrite) body['overwrite_guid'] = overwrite;
    const { json } = await this.ok(`/meal/${source.meal_id}/duplicate_meal`, { method: 'POST', body });
    const copied = isRecord(json) ? parseMeal(json) : null;
    if (!copied) throw new NagramError('The site copied the meal but sent no usable answer; check the target day with get_day.');
    // A replaced meal's old water logs are gone with it on the site; the new lines need their own.
    const warnings = await this.mirrorDrinks(input.toDate, copied.entries);
    return { meal_id: copied.meal_id, entries: copied.entries, replaced: overwrite !== null, warnings };
  }

  /**
   * Copies a whole day. The site REPLACES the target day, so a target that already
   * has entries is refused unless `replace` is set.
   */
  async copyDay(input: { date: string; toDate: string; replace: boolean }): Promise<{ date: string; meals: number; entries: number; replaced_entries: number; warnings: string[] }> {
    assertCalendarDate(input.date);
    assertCalendarDate(input.toDate);
    if (input.date === input.toDate) throw new NagramError('Source and target are the same day.');
    const source = await this.getDay(input.date, { fresh: true });
    if (source.meals.every(m => m.entries.length === 0)) throw new NagramError(`${input.date} has no entries to copy.`);
    const target = await this.getDay(input.toDate, { fresh: true });
    const existing = target.meals.reduce((n, m) => n + m.entries.length, 0);
    if (existing > 0 && !input.replace) {
      throw new NagramError(
        `${input.toDate} already has ${existing} entr${existing === 1 ? 'y' : 'ies'}, and copying a day REPLACES the target day. ` +
          'Ask the user, then call again with replace=true to overwrite it, or copy single meals with copy_meal instead.',
      );
    }
    const { json } = await this.ok(`/meal_day/${input.date}/duplicate_day`, { method: 'POST', body: { date: input.toDate } });
    const copied = isRecord(json) ? parseDay(input.toDate, json, true) : null;
    if (!copied) throw new NagramError('The site copied the day but sent no usable answer; check the target day with get_day.');
    const warnings = await this.mirrorDrinks(input.toDate, copied.meals.flatMap(m => m.entries));
    return {
      date: input.toDate,
      meals: copied.meals.length,
      entries: copied.meals.reduce((n, m) => n + m.entries.length, 0),
      replaced_entries: existing,
      warnings,
    };
  }

  /** Writes a saved meal ("moje jídlo") into a day as a new meal block. */
  async logSavedMeal(input: { mealId: string; date: string; mealType: MealType }): Promise<{ meal_id: string; entries: DiaryEntry[]; warnings: string[] }> {
    assertUuid(input.mealId, 'meal_id');
    assertCalendarDate(input.date);
    const { json } = await this.ok(`/meal/${input.mealId}/duplicate_meal`, { method: 'POST', body: { date: input.date, meal_type: input.mealType } });
    const copied = isRecord(json) ? parseMeal(json) : null;
    if (!copied) throw new NagramError('The site wrote the meal but sent no usable answer; check the day with get_day.');
    const warnings = await this.mirrorDrinks(input.date, copied.entries);
    return { meal_id: copied.meal_id, entries: copied.entries, warnings };
  }

  // ---------------------------------------------------------------- saved meals ("moje jídla")

  /** The day used as scratch space to build a saved meal: the first empty day of the year 2099 counting down. */
  private async scratchDay(): Promise<string> {
    for (let n = 0; n < 5; n++) {
      const date = shiftDate('2099-12-31', -n);
      if (!(await this.getDay(date, { fresh: true })).exists) return date;
    }
    throw new NagramError('Could not find an empty scratch day to build the meal on; try again later.');
  }

  /** Saves a meal of the diary under a name (the site copies it; the diary meal stays). */
  async saveMealFromDiary(input: { date: string; mealType: MealType; name: string; description?: string }): Promise<SavedMeal> {
    assertCalendarDate(input.date);
    const name = input.name.trim();
    if (name === '') throw new NagramError('Give the saved meal a name.');
    const day = await this.getDay(input.date, { fresh: true });
    const meal = day.meals.find(m => m.meal_type === input.mealType && m.entries.length > 0);
    if (!meal) throw new NagramError(`There is no ${input.mealType} with entries on ${input.date}.`);
    const { json } = await this.ok(`/meal/${meal.meal_id}/save_user_meal`, {
      method: 'POST',
      body: { name, description: input.description ?? '', meal_type: input.mealType },
    });
    const saved = isRecord(json) ? parseSavedMeal(json) : null;
    if (!saved) throw new NagramError('The site saved the meal but sent no usable answer; check with list_my_meals.');
    return saved;
  }

  /**
   * Creates a saved meal from scratch: the foods are validated first, then the site's own
   * "save this meal" is run on a throw-away meal built on a scratch day far in the future,
   * the remaining foods are added to the saved copy, and the scratch day is removed again.
   * The `description` is free text (a place for the preparation steps).
   */
  async createSavedMeal(input: {
    name: string;
    description?: string;
    mealType: MealType;
    items: Array<{ foodId: string } & Quantity>;
  }): Promise<SavedMeal> {
    const name = input.name.trim();
    if (name === '') throw new NagramError('Give the saved meal a name.');
    if (input.items.length === 0) throw new NagramError('A saved meal needs at least one food.');
    if (input.items.length > 30) throw new NagramError('At most 30 foods per saved meal.');
    // Everything that can be refused is checked before anything is written.
    const lines: Array<{ food: Food; amount: number }> = [];
    for (const item of input.items) {
      const food = await this.getFood(item.foodId);
      lines.push({ food, amount: this.resolveAmount(food, item) });
    }
    const scratch = await this.scratchDay();
    let savedId: string | null = null;
    try {
      const { mealId } = await this.ensureMeal(scratch, input.mealType);
      const first = lines[0] as { food: Food; amount: number };
      await this.ok('/meal_ingredient', { method: 'POST', body: { meal: mealId, ingredient: first.food.food_id, amount: first.amount } });
      const { json } = await this.ok(`/meal/${mealId}/save_user_meal`, {
        method: 'POST',
        body: { name, description: input.description ?? '', meal_type: input.mealType },
      });
      savedId = isRecord(json) && typeof json['guid'] === 'string' ? json['guid'] : null;
      if (!savedId) throw new NagramError('The site saved the meal but did not say its id; check with list_my_meals.');
      for (const line of lines.slice(1)) {
        await this.ok('/meal_ingredient', { method: 'POST', body: { meal: savedId, ingredient: line.food.food_id, amount: line.amount } });
      }
      const id = savedId;
      const listed = await this.listSavedMeals(50, 0);
      const found = listed.items.find(m => m.meal_id === id);
      if (!found) throw new NagramError('The meal was created but could not be read back; check with list_my_meals.');
      savedId = null; // done: nothing to roll back
      return found;
    } catch (error) {
      if (savedId !== null) await this.deleteMealQuietly(savedId); // a half-built saved meal is worse than none
      throw error;
    } finally {
      try {
        const day = await this.getDay(scratch, { fresh: true });
        if (day.exists) await this.ok(`/meal_day/${scratch}`, { method: 'DELETE' }, [404]);
      } catch (error) {
        if (isFatal(error)) throw error;
        // An empty scratch day in 2099 is harmless; the next run reuses or skips it.
      }
    }
  }

  /** Deletes one of the user's saved meals. Refuses any id that is not in the saved-meals list, so a meal of a diary day is never touched. */
  async deleteSavedMeal(mealId: string): Promise<{ name: string | null }> {
    assertUuid(mealId, 'meal_id');
    for (let offset = 0; offset < 500; offset += 50) {
      const page = await this.listSavedMeals(50, offset);
      const found = page.items.find(m => m.meal_id === mealId);
      if (found) {
        await this.ok(`/meal/${mealId}`, { method: 'DELETE' });
        return { name: found.name };
      }
      if (offset + 50 >= page.total) break;
    }
    throw new NagramError(`${mealId} is not one of your saved meals. Get ids from list_my_meals.`);
  }

  /**
   * Puts the saved meals in the given order (the first id first); saved meals left out follow in their present order.
   * Only ids of the user's own saved meals are accepted: the site would silently ignore any other.
   */
  async reorderSavedMeals(mealIds: string[]): Promise<SavedMeal[]> {
    for (const id of mealIds) assertUuid(id, 'meal_id');
    if (new Set(mealIds).size !== mealIds.length) throw new NagramError('A meal_id is listed twice.');
    const all: SavedMeal[] = [];
    let total = 0;
    for (let offset = 0; offset < 1000; offset += 50) {
      const page = await this.listSavedMeals(50, offset);
      all.push(...page.items);
      total = page.total;
      if (offset + 50 >= page.total) break;
    }
    // Ordering only part of the list would leave the rest interleaved with stale positions.
    if (all.length !== total) throw new NagramError(`Could only read ${all.length} of your ${total} saved meals, so the order is not changed.`);
    const unknown = mealIds.filter(id => !all.some(m => m.meal_id === id));
    if (unknown.length) throw new NagramError(`Not saved meals of yours: ${unknown.join(', ')}. Get ids from list_my_meals.`);
    const ordered = [...mealIds.map(id => all.find(m => m.meal_id === id) as SavedMeal), ...all.filter(m => !mealIds.includes(m.meal_id))];
    await this.ok('/meal/set_meal_orders', { method: 'POST', body: ordered.map((m, order) => ({ guid: m.meal_id, order })) });
    return ordered;
  }

  // ---------------------------------------------------------------- water

  async logWater(input: { date: string; amountMl: number; name?: string }): Promise<WaterLog> {
    assertCalendarDate(input.date);
    if (!(input.amountMl > 0)) throw new NagramError('amount_ml must be greater than 0.');
    const { json } = await this.ok('/water_intake', {
      method: 'POST',
      body: { amount: Math.round(input.amountMl), log_name: input.name?.trim() || 'Voda', date: input.date },
    });
    const log = isRecord(json) ? parseWaterLog(json) : null;
    if (!log) throw new NagramError('The site saved the water but sent no usable answer; check the day with get_day.');
    return log;
  }

  /** Deletes a water log. A log that mirrors a drink line should be removed by deleting that line instead. */
  async deleteWaterLog(date: string, waterLogId: string): Promise<{ mirrors_entry: string | null }> {
    assertUuid(waterLogId, 'water_log_id');
    const day = await this.getDay(date, { fresh: true });
    const log = day.water_logs.find(w => w.water_log_id === waterLogId);
    if (!log) throw new NagramError(`No water log ${waterLogId} on ${date}.`);
    if (log.entry_id) {
      throw new NagramError(`That water log mirrors the drink line ${log.entry_id}; delete that line with delete_diary_entry and the log goes with it.`);
    }
    await this.ok(`/water_intake/${waterLogId}`, { method: 'DELETE' });
    return { mirrors_entry: null };
  }

  async setWaterGoal(ml: number): Promise<void> {
    if (!Number.isFinite(ml) || ml < 250 || ml > 10_000) throw new NagramError('The drinking goal must be between 250 and 10000 ml.');
    await this.ok('/meal_plan/set_water_goal', { method: 'POST', body: { water_intake_goal: Math.round(ml) } });
  }

  private isDrink(entry: DiaryEntry): boolean {
    return entry.kind === 'food' && entry.sub_food_category !== null && DRINK_CATEGORIES.has(entry.sub_food_category);
  }

  /** Writes the water logs the web app would write for new drink lines. Failures become warnings: the diary lines are already saved. */
  private async mirrorDrinks(date: string, entries: DiaryEntry[]): Promise<string[]> {
    const warnings: string[] = [];
    for (const entry of entries.filter(e => this.isDrink(e) && e.amount !== null)) {
      if (entry.unit === 'piece') {
        // The water log is in millilitres; a drink counted in pieces has no volume to write.
        warnings.push(`"${entry.name}" is counted in pieces, so no water log was written for it (add one with log_water if it should count).`);
        continue;
      }
      try {
        await this.ok('/water_intake', {
          method: 'POST',
          body: { amount: Math.round(entry.amount ?? 0), log_name: entry.name, date, ingredient_guid: entry.entry_id },
        });
      } catch (error) {
        if (isFatal(error)) throw error;
        warnings.push(`"${entry.name}" was saved but its water log was not (hydration totals may be low): ${errorMessage(error)}`);
      }
    }
    return warnings;
  }

  private async updateMirror(day: DiaryDay, entry: DiaryEntry): Promise<string[]> {
    if (!this.isDrink(entry) || entry.amount === null) return [];
    const log = day.water_logs.find(w => w.entry_id === entry.entry_id);
    if (!log) return [];
    try {
      await this.ok(`/water_intake/${log.water_log_id}`, { method: 'PATCH', body: { amount: Math.round(entry.amount), log_name: entry.name } });
      return [];
    } catch (error) {
      if (isFatal(error)) throw error;
      return [`The line was changed but its water log was not (hydration totals may be off): ${errorMessage(error)}`];
    }
  }

  private async deleteMealQuietly(mealId: string): Promise<void> {
    try {
      await this.ok(`/meal/${mealId}`, { method: 'DELETE' }, [404]);
    } catch (error) {
      if (isFatal(error)) throw error;
      // An empty meal block left behind is harmless.
    }
  }

  // ================================================================= body and goals

  /** Records body measurements for a day; only the given values change. */
  async saveBody(date: string, values: BodyInput): Promise<BodyRecord> {
    assertCalendarDate(date);
    const map: Array<[keyof BodyInput, string]> = [
      ['weight', 'weight'],
      ['muscle_mass', 'muscle_mass'],
      ['body_fat', 'body_fat'],
      ['waist', 'waist_girth'],
      ['hips', 'hips_girth'],
      ['chest', 'chest_girth'],
      ['thigh', 'thigh_girth'],
      ['arm', 'arm_girth'],
    ];
    const fields: Record<string, string> = {};
    for (const [key, site] of map) {
      const v = values[key];
      if (v === undefined || v === null) continue;
      if (!Number.isFinite(v) || v <= 0 || v > 1000) throw new NagramError(`${key} must be a positive number.`);
      fields[site] = String(v);
    }
    if (Object.keys(fields).length === 0) throw new NagramError('Give at least one measurement.');
    const existing = (await this.getBodyRecords(date, date)).some(r => r.date === date);
    const { json } = existing
      ? await this.ok(`/body_composition/${date}`, { method: 'PATCH', body: fields })
      : await this.ok('/body_composition', { method: 'POST', body: { date, ...fields } });
    const record = isRecord(json) ? parseBody(json) : null;
    if (!record) throw new NagramError('The site saved the measurements but sent no usable answer; check with get_body_history.');
    return record;
  }

  /**
   * Changes goals the way the site's goal form does: for one day (or from that
   * day on), and, when the day is today, also the account's default goals that new
   * days start from. Only the given values change. kcal and kilojoules are kept in step.
   */
  async updateGoals(input: { date: string; values: GoalsInput; futureDays: boolean }): Promise<{ before: Goals | null; after: Goals | null; applied_to: string[]; warnings: string[] }> {
    assertCalendarDate(input.date);
    const day = await this.getDay(input.date, { fresh: true });
    const before = day.goals ?? (await this.getProfileGoals()).default_goals;
    if (!before) throw new NagramError('The site has no goals for that day to start from; set them in the app once first.');
    const v = input.values;
    const next: Goals = { ...before };
    for (const key of ['protein', 'carbohydrates', 'fat', 'fiber', 'sugars', 'saturated_fat', 'salt'] as const) {
      const value = v[key];
      if (value !== undefined) next[key] = value;
    }
    if (v.kcal !== undefined && v.kilojoules !== undefined) throw new NagramError('Give kcal or kilojoules, not both.');
    if (v.kcal !== undefined) {
      next.kcal = Math.round(v.kcal);
      next.kilojoules = kcalToKj(v.kcal);
    } else if (v.kilojoules !== undefined) {
      next.kilojoules = Math.round(v.kilojoules);
      next.kcal = kjToKcal(v.kilojoules);
    }
    if (JSON.stringify(next) === JSON.stringify(before)) throw new NagramError('Those values are already the goals; nothing to change.');
    for (const [key, value] of Object.entries(next)) {
      if (value === null || !Number.isFinite(value) || value < 0) throw new NagramError(`${key} must be a number of 0 or more (the site needs all goals set).`);
    }
    const payload = {
      kilojoules: next.kilojoules,
      calories: next.kcal,
      protein: next.protein,
      carbohydrates: next.carbohydrates,
      fat: next.fat,
      fiber: next.fiber,
      sugars: next.sugars,
      saturated_fats: next.saturated_fat,
      salt: next.salt,
    };
    const applied: string[] = [];
    if (input.futureDays) {
      await this.ok('/meal_day/bulk_update_goals', { method: 'POST', body: { ...payload, start_date: input.date } });
      applied.push(`${input.date} and every later day that already exists`);
    } else {
      await this.ok('/meal_day/update_day_goals', { method: 'POST', body: { ...payload, date: input.date } });
      applied.push(input.date);
    }
    const warnings: string[] = [];
    if (input.date === todayPrague()) {
      try {
        await this.ok(`/user/${await this.me()}/macros_premium`, { method: 'PATCH', body: payload });
        applied.push('the default goals new days start from');
      } catch (error) {
        // The day's goals are already written, so this must not look like "nothing changed".
        const why = error instanceof NagramError && /Premium/.test(error.message) ? 'that needs NaGram Premium' : errorMessage(error);
        warnings.push(`The goals of ${input.date} were changed, but the default goals new days start from were not (${why}).`);
      }
    }
    const macroEnergy = ((next.protein ?? 0) + (next.carbohydrates ?? 0)) * 4 + (next.fat ?? 0) * 9;
    if (next.kcal !== null && Math.abs(macroEnergy - next.kcal) > 100) {
      warnings.push(`Protein, carbohydrate and fat add up to about ${Math.round(macroEnergy)} kcal, which differs from the energy goal of ${next.kcal} kcal by more than 100.`);
    }
    return { before, after: next, applied_to: applied, warnings };
  }
}

// ===================================================================== helpers

function dedupe(foods: Array<Food | null>): Food[] {
  const seen = new Set<string>();
  const out: Food[] = [];
  for (const f of foods) {
    if (f && !seen.has(f.food_id)) {
      seen.add(f.food_id);
      out.push(f);
    }
  }
  return out;
}

function assertUuid(value: string, what: string): void {
  if (!UUID.test(value)) throw new NagramError(`${what} "${value}" is not an id (36 characters like 123e4567-e89b-12d3-a456-426614174000).`);
}

function assertRange(from: string, to: string, maxDays: number): void {
  const n = daysBetween(from, to) + 1;
  if (n < 1) throw new NagramError('"from" must not be after "to".');
  if (n > maxDays) throw new NagramError(`That is ${n} days; at most ${maxDays} are allowed here.`);
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export { assertRange };
