/**
 * Ready-made prompts. In clients that support MCP prompts (Claude shows them
 * as slash-style shortcuts) they start a multi-step task without the user
 * having to spell out which tools to call.
 */

import { z } from 'zod';
import { isoDate } from './schema.js';
import type { McpServer } from '@modelcontextprotocol/server';
import { assertCalendarDate, shiftDate, todayPrague } from '../nagram/util.js';

const text = (t: string) => ({ messages: [{ role: 'user' as const, content: { type: 'text' as const, text: t } }] });

export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    'weekly_review',
    {
      title: 'Weekly nutrition review',
      description: 'Review a stretch of days (default: the last 7 including today): energy and protein against goal, top protein sources and weight trend.',
      argsSchema: z.object({
        from: isoDate().optional().describe('First day, yyyy-MM-dd. Defaults to 6 days before "to".'),
        to: isoDate().optional().describe('Last day, yyyy-MM-dd. Defaults to today.'),
      }),
    },
    ({ from, to }) => {
      const end = to ? assertCalendarDate(to) : todayPrague();
      const start = from ? assertCalendarDate(from) : shiftDate(end, -6);
      return text(
        `Review my eating from ${start} to ${end} using my NaGram diary. Reply in the language I write in.\n\n` +
          `1. Call get_goals for my goals, then get_stats_range for the period (days and "to" matching ${start}–${end}). Report average energy and macros against the goals and how many days had food logged. Days with nothing logged are not fasting days — do not count them as such. If get_stats_range is refused (it needs Premium), use get_diary_range with detail "brief" instead.\n` +
          `2. Call get_nutrient_ranking (nutrient "protein", limit 8) for the same dates and name the main protein sources. If a food has unknown_lines, say its figure is a minimum.\n` +
          `3. Call get_body_history for the period and describe the weight trend, if there are records.\n` +
          `4. Mention water if it is notable (average drunk against the goal).\n` +
          `5. Finish with three concrete, short observations. Base everything on the numbers returned; if a call fails or a day is missing, say so instead of filling the gap.`,
      );
    },
  );

  server.registerPrompt(
    'log_favorite',
    {
      title: 'Log a favourite food',
      description: 'Log one of my favourite (or most recently logged) foods, found by name, into the diary.',
      argsSchema: z.object({
        food: z.string().describe('Part of the favourite food\'s name, e.g. "kvasový chléb".'),
        amount: z.string().optional().describe('How much, e.g. "2 slices" or "80 g". If omitted, ask me.'),
        meal: z.string().optional().describe('Which meal, e.g. "snídaně". If omitted, ask me.'),
        date: isoDate().optional().describe('yyyy-MM-dd. Defaults to today.'),
      }),
    },
    ({ food, amount, meal, date }) =>
      text(
        `Add my favourite "${food}" to my NaGram diary.\n\n` +
          `1. Call list_my_foods with query "${food}". If there are several matches, show them and ask which one I mean. If there are none, try source "recent", then search_food, and tell me which list it came from.\n` +
          `2. Amount: ${amount ?? 'not given — ask me'}. Meal: ${meal ?? 'not given — ask me'}. Date: ${date ?? 'today'}. A count like "2 slices" is logged as serving with count when the food lists that serving (serving "slice", count 2); else in its own unit (piece for countable foods) or as portions of the default portion. A weight in grams only for foods measured in g.\n` +
          `3. Tell me the food, amount, meal and date you are about to log, and call log_food only after I confirm.`,
      ),
  );

  server.registerPrompt(
    'plan_next_meal',
    {
      title: 'What should I eat next?',
      description: 'Look at what is left of today\'s goals and suggest recipes from the NaGram catalogue that fit.',
      argsSchema: z.object({
        meal: z.string().optional().describe('Which meal, e.g. "večeře". If omitted, pick the next sensible one for the time of day.'),
        wishes: z.string().optional().describe('Any wishes: "light", "high protein", "no meat"...'),
      }),
    },
    ({ meal, wishes }) =>
      text(
        `Suggest what I could eat for ${meal ?? 'my next meal'} today using my NaGram diary. Wishes: ${wishes ?? 'none'}. Reply in the language I write in.\n\n` +
          `1. Call get_day for today: read what is left of energy, protein, carbohydrates and fat (progress.remaining). Remember that a nutrient goal is a target, not an obligation to fill every gram.\n` +
          `2. Call search_recipes with the filters that fit (meal_types, kcal_max from what is left, order_by protein with order_direction desc, dietary_preference...) and, for what filters cannot say, two or three different Czech search terms; keep recipes whose nutrition_per_portion fits the remaining amounts.\n` +
          `3. Offer at most three options with their per-portion numbers and how they fit. Do not log anything; ask which one I choose and whether to log it with log_recipe (and how many portions, or grams of the finished dish).`,
      ),
  );
}
