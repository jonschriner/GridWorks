import type { CellRaw, Column } from './types.js';

const DAY = 86_400_000;
const dayNumber = (iso: string) => Math.round(Date.parse(`${iso}T00:00:00Z`) / DAY);
const isoOf = (day: number) => new Date(day * DAY).toISOString().slice(0, 10);

/**
 * Values for `count` cells that continue `seeds` (in the direction of travel; callers pass the seeds
 * reversed when filling upward or left). Two or more numeric (or date) seeds with a constant step
 * continue the series, anything else repeats the seeds in order.
 */
export function fillSeries(col: Pick<Column, 'type'>, seeds: CellRaw[], count: number): CellRaw[] {
  const out: CellRaw[] = [];
  if (seeds.length === 0 || count <= 0) return out;
  const series = seriesStep(col, seeds);
  if (series) {
    for (let k = 1; k <= count; k++) {
      const v = series.last + series.step * k;
      out.push(series.date ? isoOf(v) : roundFloat(v));
    }
    return out;
  }
  for (let k = 0; k < count; k++) out.push(seeds[k % seeds.length]);
  return out;
}

const roundFloat = (n: number) => Math.round(n * 1e9) / 1e9;

function seriesStep(col: Pick<Column, 'type'>, seeds: CellRaw[]): { last: number; step: number; date: boolean } | null {
  if (seeds.length < 2) return null;
  let nums: number[];
  const date = col.type === 'date';
  if (date) {
    if (!seeds.every((s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s))) return null;
    nums = seeds.map((s) => dayNumber(s as string));
  } else if (col.type === 'number' || col.type === 'percent') {
    if (!seeds.every((s) => typeof s === 'number')) return null;
    nums = seeds as number[];
  } else return null;
  const step = nums[1] - nums[0];
  for (let i = 2; i < nums.length; i++) if (Math.abs(nums[i] - nums[i - 1] - step) > 1e-9) return null;
  return { last: nums[nums.length - 1], step, date };
}
