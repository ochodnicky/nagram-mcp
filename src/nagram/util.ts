/** Small shared pieces with no dependencies, so any module can use them without import cycles. */

import { AsyncLocalStorage } from 'node:async_hooks';

export class NagramError extends Error {}

/**
 * Login failed, or the session could not be (re)established. Callers that loop
 * over many requests abort on this instead of retrying the login every time.
 */
export class NagramAuthError extends NagramError {}

/** The site did not answer in time, or the MCP client cancelled the call. */
export class NagramTimeoutError extends NagramError {}

/** The site kept answering 429 after the back-off; the caller should wait and try again later. */
export class NagramThrottledError extends NagramError {}

/**
 * What the client needs to know about the tool call being served. Tool handlers
 * run inside `withCallContext`, so the client can see it without a parameter on
 * every method:
 *  - `signal` stops the call's requests when the MCP client cancels or
 *    disconnects. It is only set for read-only tools: abandoning a write
 *    half-way would leave the caller unsure whether it landed.
 *  - `readOnly` picks the wording of a timeout error (a read can simply be
 *    retried; a write may have landed and must be checked first).
 */
export interface CallContext {
  signal?: AbortSignal;
  readOnly: boolean;
}

const callContext = new AsyncLocalStorage<CallContext>();

export function withCallContext<T>(context: CallContext, fn: () => Promise<T>): Promise<T> {
  return callContext.run(context, fn);
}

export function currentCallContext(): CallContext | undefined {
  return callContext.getStore();
}

/** Runs `fn` outside any call context: for work shared between calls (the login), which one caller's cancel must not abort. */
export function outsideCallContext<T>(fn: () => Promise<T>): Promise<T> {
  return callContext.exit(fn);
}

/** True for errors that mean "stop the whole operation" rather than "this one item failed". */
export function isFatal(error: unknown): boolean {
  return error instanceof NagramAuthError || error instanceof NagramTimeoutError || error instanceof NagramThrottledError;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The site sends decimals as strings ("75.5") and unknown values as null.
 * Returns null for an absent or unparseable value rather than a misleading 0.
 */
export function num(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const normalised = value.replace(/\s/g, '').replace(',', '.');
  if (normalised === '') return null;
  const n = Number(normalised);
  return Number.isFinite(n) ? n : null;
}

/** Rounds to `digits` decimals; null stays null. Keeps float noise ("0.30000000000000004") out of results. */
export function round(value: number | null, digits = 1): number | null {
  if (value === null) return null;
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

/** Lower-case, accent-free: the form the site's own search box sends (and matches against `name_unaccented`). */
export function normalizeText(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
}

// ----------------------------------------------------------------- dates (ISO yyyy-MM-dd)

export const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Throws unless `date` is a real calendar day in yyyy-MM-dd form; returns it unchanged. */
export function assertCalendarDate(date: string): string {
  if (!ISO_DATE.test(date)) throw new NagramError(`"${date}" is not a date — use yyyy-MM-dd, for example 2026-12-05.`);
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) {
    throw new NagramError(`"${date}" is not a real calendar day.`);
  }
  return date;
}

/** An instant as the yyyy-MM-dd date on the Czech wall clock. */
export function pragueDate(instant: Date): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Prague',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).formatToParts(instant);
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function todayPrague(): string {
  return pragueDate(new Date());
}

/** yyyy-MM-dd shifted by whole days, on the calendar (no time-zone effects). */
export function shiftDate(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`;
}

/** Whole days from `from` to `to` (positive when `to` is later). */
export function daysBetween(from: string, to: string): number {
  const f = from.split('-').map(Number) as [number, number, number];
  const t = to.split('-').map(Number) as [number, number, number];
  return Math.round((Date.UTC(t[0], t[1] - 1, t[2]) - Date.UTC(f[0], f[1] - 1, f[2])) / 86_400_000);
}

/** Every day from `from` to `to`, both included. */
export function enumerateDays(from: string, to: string): string[] {
  const n = daysBetween(from, to);
  return Array.from({ length: Math.max(0, n + 1) }, (_, i) => shiftDate(from, i));
}

/** The distinct {year, month} pairs a range touches, in order. */
export function monthsBetween(from: string, to: string): Array<{ year: number; month: string }> {
  const out: Array<{ year: number; month: string }> = [];
  for (const d of enumerateDays(from, to)) {
    const year = Number(d.slice(0, 4));
    const month = d.slice(5, 7);
    const last = out[out.length - 1];
    if (!last || last.year !== year || last.month !== month) out.push({ year, month });
  }
  return out;
}
