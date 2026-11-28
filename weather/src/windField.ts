import type { WindSample, WindSampler } from './routing.js';
import { timeoutSignal } from './timeoutSignal.js';

/**
 * The wind the router sails through: a grid of forecasts over the passage area,
 * sampled continuously in space and time.
 *
 * Fetched once for the whole passage and held in memory, so a route can be
 * recomputed — a different departure time, a different polar — without going
 * back to the network. That is what lets routing run at sea on cached data.
 *
 * Wind is interpolated as vectors, never as degrees. Averaging 350° and 10°
 * arithmetically gives 180°, a southerly reported in a northerly breeze, and a
 * router fed that would confidently sail the wrong way.
 */

const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';
const FETCH_TIMEOUT_MS = 20_000;

export interface Bounds {
  north: number;
  south: number;
  /**
   * May exceed 180 for an area that spans the 180th meridian: a box from 170°E
   * to 170°W is `west: 170, east: 190`. `west` is always the smaller number, so
   * a grid's longitudes ascend, and `lonInGrid` maps a position onto them.
   */
  east: number;
  west: number;
}

/** A longitude folded into -180..180, which is what a forecast API wants. */
export function wrapLon(lon: number): number {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

/**
 * A longitude expressed the way a grid's axis expresses it.
 *
 * The router keeps positions in -180..180 and a grid over the 180th meridian
 * runs past 180, so 175°W is -175 to one and 185 to the other. Returns the
 * longitude shifted by a whole turn when that puts it on the axis, and
 * unchanged when nothing does (the caller then finds it off the grid).
 */
export function lonInGrid(lons: number[], lon: number): number {
  if (!lons.length) return lon;
  const first = lons[0];
  const last = lons[lons.length - 1];
  if (lon >= first && lon <= last) return lon;
  if (lon + 360 >= first && lon + 360 <= last) return lon + 360;
  if (lon - 360 >= first && lon - 360 <= last) return lon - 360;
  return lon;
}

export interface WindField {
  /** The model this field came from, as Open-Meteo names it. */
  model: string;
  lats: number[];
  lons: number[];
  /** Epoch ms for each forecast hour. */
  times: number[];
  /** u[timeIndex][latIndex][lonIndex] — eastward component, knots. */
  u: number[][][];
  /** v[timeIndex][latIndex][lonIndex] — northward component, knots. */
  v: number[][][];
  /**
   * gust[timeIndex][latIndex][lonIndex] — gust speed, knots. NaN where the
   * model gave none.
   *
   * Carried but never routed on: a boat does not sail its polar in a gust, it
   * reefs for one. The number a passage summary wants is the worst gust it
   * will see, which is what decides how the boat is set up, not how fast it
   * goes. Costs nothing to fetch — Open-Meteo meters coordinates, not
   * variables, so an extra hourly field rides along on a grid already paid for.
   */
  gust: number[][][];
}

export interface WindFieldOptions {
  /** Grid spacing in degrees. Default 1°, about 60 nm. */
  resolutionDeg?: number;
  /** Forecast horizon in days, capped by what the model publishes. Default 7. */
  days?: number;
  /** Degrees of margin around the passage, so a detour stays inside the grid. Default 2°. */
  marginDeg?: number;
  /**
   * Which forecast model to ask for, as Open-Meteo names it. Default
   * 'best_match', which is what the app has always used.
   *
   * Requested one model per call rather than several in one, which the API
   * also allows. That is deliberate: a multi-model response renames every
   * variable to carry the model as a suffix, and this code has been bitten
   * before by parsing a response shape nobody had ever seen. One model per
   * request keeps the shape identical to the one already verified against the
   * live API, and lets a second model fail on its own without taking the
   * first down with it.
   */
  model?: string;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
}

/** The area a passage needs wind for, with room to detour around weather. */
export function boundsForPassage(
  start: { lat: number; lon: number },
  destination: { lat: number; lon: number },
  marginDeg = 2
): Bounds {
  const north = Math.min(90, Math.max(start.lat, destination.lat) + marginDeg);
  const south = Math.max(-90, Math.min(start.lat, destination.lat) - marginDeg);
  const lower = Math.min(start.lon, destination.lon);
  const upper = Math.max(start.lon, destination.lon);

  /*
    More than half the world apart in longitude means the short way is across
    the 180th meridian. Fiji to Samoa is 178°E to 172°W: ten degrees of sea,
    and the box used to be the other 350, which is a grid of several thousand
    points the API refuses and a passage that could not be planned. The box now
    runs east from the eastern-hemisphere end, past 180.
  */
  if (upper - lower > 180) {
    return { north, south, west: upper - marginDeg, east: lower + 360 + marginDeg };
  }
  return {
    north,
    south,
    east: Math.min(180, upper + marginDeg),
    west: Math.max(-180, lower - marginDeg)
  };
}

function axis(from: number, to: number, stepDeg: number): number[] {
  const values: number[] = [];
  for (let v = from; v <= to + 1e-9; v += stepDeg) values.push(Math.round(v * 1000) / 1000);
  if (values.length === 0) values.push(from);
  return values;
}

/** Meteorological direction (FROM) and speed to eastward/northward components. */
export function toComponents(speedKts: number, directionFromDeg: number): { u: number; v: number } {
  const rad = (directionFromDeg * Math.PI) / 180;
  return { u: -speedKts * Math.sin(rad), v: -speedKts * Math.cos(rad) };
}

/** Components back to speed and the direction the wind blows FROM. */
export function fromComponents(u: number, v: number): WindSample {
  const speedKts = Math.hypot(u, v);
  const directionDeg = (((Math.atan2(-u, -v) * 180) / Math.PI) + 360) % 360;
  return { speedKts, directionDeg };
}

/**
 * Fetch the wind grid for a passage.
 *
 * Open-Meteo takes many coordinates in one request and answers with one
 * forecast object per point, which keeps a whole passage to a single call.
 * Grids are deliberately coarse: 1° is finer than the models resolve for
 * offshore planning, and every extra point is payload a boat may be pulling
 * over a satellite link.
 */
export async function fetchWindField(
  bounds: Bounds,
  options: WindFieldOptions = {}
): Promise<WindField> {
  const { resolutionDeg = 1, days = 7, model = 'best_match', fetchImpl = fetch } = options;

  const lats = axis(bounds.south, bounds.north, resolutionDeg);
  const lons = axis(bounds.west, bounds.east, resolutionDeg);

  const latParam: number[] = [];
  const lonParam: number[] = [];
  // The axis may run past 180; the API is asked for the same points in -180..180.
  for (const la of lats) for (const lo of lons) { latParam.push(la); lonParam.push(Math.round(wrapLon(lo) * 1000) / 1000); }

  const url =
    `${FORECAST_URL}?latitude=${latParam.join(',')}&longitude=${lonParam.join(',')}` +
    '&hourly=wind_speed_10m,wind_direction_10m,wind_gusts_10m&wind_speed_unit=kn' +
    `&forecast_days=${Math.min(16, Math.max(1, Math.round(days)))}` +
    `&models=${encodeURIComponent(model)}`;

  const res = await fetchImpl(url, { signal: timeoutSignal(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Open-Meteo wind field returned HTTP ${res.status}`);
  const payload = await res.json();

  // One coordinate comes back as an object, many as an array.
  const points: any[] = Array.isArray(payload) ? payload : [payload];
  if (points.length !== lats.length * lons.length) {
    throw new Error(
      `Open-Meteo returned ${points.length} forecast points for a ${lats.length}x${lons.length} grid.`
    );
  }

  const timeStrings: string[] = points[0]?.hourly?.time ?? [];
  if (!timeStrings.length) throw new Error('Open-Meteo wind field contained no hourly data.');
  // Upstream times carry no zone suffix and default to GMT.
  const times = timeStrings.map((t) => Date.parse(/[Zz+]/.test(t) ? t : `${t}Z`));

  const u: number[][][] = [];
  const v: number[][][] = [];
  const gust: number[][][] = [];
  for (let t = 0; t < times.length; t++) {
    const uPlane: number[][] = [];
    const vPlane: number[][] = [];
    const gPlane: number[][] = [];
    for (let i = 0; i < lats.length; i++) {
      const uRow: number[] = [];
      const vRow: number[] = [];
      const gRow: number[] = [];
      for (let j = 0; j < lons.length; j++) {
        const point = points[i * lons.length + j];
        const speed = point?.hourly?.wind_speed_10m?.[t];
        const dir = point?.hourly?.wind_direction_10m?.[t];
        const g = point?.hourly?.wind_gusts_10m?.[t];
        if (Number.isFinite(speed) && Number.isFinite(dir)) {
          const c = toComponents(speed, dir);
          uRow.push(c.u);
          vRow.push(c.v);
        } else {
          uRow.push(NaN);
          vRow.push(NaN);
        }
        // Independent of the wind above: a model that gave a wind but no gust
        // should still give a wind.
        gRow.push(Number.isFinite(g) ? g : NaN);
      }
      uPlane.push(uRow);
      vPlane.push(vRow);
      gPlane.push(gRow);
    }
    u.push(uPlane);
    v.push(vPlane);
    gust.push(gPlane);
  }

  return { model, lats, lons, times, u, v, gust };
}

function slot(values: number[], target: number): { lo: number; hi: number; frac: number } | null {
  if (!values.length) return null;
  if (target < values[0] || target > values[values.length - 1]) return null;
  let hi = 1;
  while (hi < values.length - 1 && values[hi] < target) hi++;
  const lo = hi - 1;
  const span = values[hi] - values[lo];
  return { lo, hi, frac: span === 0 ? 0 : (target - values[lo]) / span };
}

/**
 * A sampler over a fetched field, for the router to call.
 *
 * Returns null outside the grid in space or time rather than clamping to the
 * edge: a router told the wind at the boundary continues forever will happily
 * plan a passage through forecast it does not have.
 */
/**
 * The last hour a wind field covers in full, epoch ms, or null if it covers none.
 *
 * What `routeIsochrone`'s `forecastEndsMs` wants. The last entry of `times` is
 * not quite it: a model's final hours sometimes come back with gaps, and the
 * sampler returns nothing where any of the four cells around a position is
 * missing. Reading back from the end to the first hour with no gaps anywhere
 * puts the line where the forecast actually stops being usable, so a route
 * that runs out in that ragged tail is told the forecast ended rather than
 * that it met a calm.
 */
export function forecastEndOf(field: WindField): number | null {
  for (let t = field.times.length - 1; t >= 0; t--) {
    const u = field.u[t];
    const v = field.v[t];
    if (!u || !v) continue;
    let complete = true;
    for (let y = 0; y < u.length && complete; y++) {
      for (let x = 0; x < u[y].length; x++) {
        if (!Number.isFinite(u[y][x]) || !Number.isFinite(v[y]?.[x])) { complete = false; break; }
      }
    }
    if (complete) return field.times[t];
  }
  return null;
}

export function createWindSampler(field: WindField): WindSampler {
  return (lat: number, lon: number, timeMs: number): WindSample | null => {
    const y = slot(field.lats, lat);
    const x = slot(field.lons, lonInGrid(field.lons, lon));
    const t = slot(field.times, timeMs);
    if (!y || !x || !t) return null;

    const at = (ti: number, yi: number, xi: number) => ({
      u: field.u[ti]?.[yi]?.[xi],
      v: field.v[ti]?.[yi]?.[xi]
    });

    const blend = (ti: number) => {
      const c00 = at(ti, y.lo, x.lo);
      const c01 = at(ti, y.lo, x.hi);
      const c10 = at(ti, y.hi, x.lo);
      const c11 = at(ti, y.hi, x.hi);
      const values = [c00, c01, c10, c11];
      if (values.some((c) => !Number.isFinite(c.u) || !Number.isFinite(c.v))) return null;
      const low = {
        u: c00.u! + (c01.u! - c00.u!) * x.frac,
        v: c00.v! + (c01.v! - c00.v!) * x.frac
      };
      const high = {
        u: c10.u! + (c11.u! - c10.u!) * x.frac,
        v: c10.v! + (c11.v! - c10.v!) * x.frac
      };
      return {
        u: low.u + (high.u - low.u) * y.frac,
        v: low.v + (high.v - low.v) * y.frac
      };
    };

    const before = blend(t.lo);
    const after = blend(t.hi);
    if (!before || !after) return null;

    const sample = fromComponents(
      before.u + (after.u - before.u) * t.frac,
      before.v + (after.v - before.v) * t.frac
    );

    // Gusts are a scalar, so they interpolate directly — and unlike the wind
    // they are allowed to be missing without costing the sample. A model that
    // publishes no gust field should not take the wind down with it.
    const gustAt = (ti: number): number | null => {
      const c = [
        field.gust[ti]?.[y.lo]?.[x.lo],
        field.gust[ti]?.[y.lo]?.[x.hi],
        field.gust[ti]?.[y.hi]?.[x.lo],
        field.gust[ti]?.[y.hi]?.[x.hi]
      ];
      if (c.some((g) => !Number.isFinite(g))) return null;
      const low = c[0]! + (c[1]! - c[0]!) * x.frac;
      const high = c[2]! + (c[3]! - c[2]!) * x.frac;
      return low + (high - low) * y.frac;
    };
    const gustBefore = gustAt(t.lo);
    const gustAfter = gustAt(t.hi);
    sample.gustKts =
      gustBefore !== null && gustAfter !== null
        ? gustBefore + (gustAfter - gustBefore) * t.frac
        : null;

    return sample;
  };
}
