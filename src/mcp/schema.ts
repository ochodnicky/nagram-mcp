/** Schema pieces shared by the tools and the prompts. */

import { z } from 'zod';
import { MEAL_TYPES, MEALS } from '../nagram/types.js';

/**
 * An ISO date, yyyy-MM-dd. The pattern is published in the JSON Schema, so a
 * client sees the format before calling instead of learning it from an error.
 * Whether the day exists in the calendar is still checked by the client.
 */
export const isoDate = () => z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the yyyy-MM-dd format, for example 2026-12-05.');

export const mealType = () =>
  z.enum(MEAL_TYPES).describe(
    `Which meal slot: ${Object.entries(MEALS)
      .map(([id, name]) => `${id} = ${name}`)
      .join(', ')}.`,
  );
