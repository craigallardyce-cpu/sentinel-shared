import { describe, it, expect } from 'vitest';
import { routeIsochrone, type WindSampler } from '../src/routing.js';
import { forecastEndOf, type WindField } from '../src/windField.js';
import { GENERIC_POLARS } from '../src/polars.js';

const polar = GENERIC_POLARS.cruisingMonohull;
const DEPARTURE = Date.UTC(2026, 7, 22, 0, 0, 0);
const HOUR = 3_600_000;

/** A beam reach eastward, forecast for `hours` from departure and nothing after. */
const windUntil = (hours: number): WindSampler => (_lat, _lon, timeMs) =>
  timeMs <= DEPARTURE + hours * HOUR ? { speedKts: 14, directionDeg: 0 } : null;

const start = { lat: 40, lon: -70 };
// About 600 nm due east: two days or more for a cruising boat on a beam reach.
const farEast = { lat: 40, lon: -57 };

describe('a passage longer than the forecast', () => {
  it('stops where the forecast ends and says so, when told where that is', () => {
    const result = routeIsochrone({
      start, destination: farEast, departure: DEPARTURE, polar,
      wind: windUntil(24),
      forecastEndsMs: DEPARTURE + 24 * HOUR
    });
    expect(result.reachedDestination).toBe(false);
    expect(result.forecastEnded).toBe(true);
    expect(result.forecastEndsAt).toBe(new Date(DEPARTURE + 24 * HOUR).toISOString());
    // Sailed through the last forecast hour on that hour's wind, and no further.
    expect(result.etaHours).toBeLessThanOrEqual(25);
    expect(result.etaHours).toBeGreaterThan(20);
    expect(result.legs.length).toBeGreaterThan(10);
    expect(result.shortOfDestinationNm).toBeGreaterThan(200);
    expect(result.shortOfDestinationNm).toBeLessThan(600);
    const said = result.warnings.find((w) => w.startsWith('The wind forecast ends'));
    expect(said).toContain(`${result.shortOfDestinationNm} nm short`);
    // Not read as a calm, and not as the time limit.
    expect(result.warnings.some((w) => /stalled|not reached within/i.test(w))).toBe(false);
  });

  it('still reads as a stall when no forecast end was given', () => {
    const result = routeIsochrone({
      start, destination: farEast, departure: DEPARTURE, polar,
      wind: windUntil(24)
    });
    expect(result.forecastEnded).toBe(false);
    expect(result.forecastEndsAt).toBeNull();
    expect(result.shortOfDestinationNm).toBeNull();
    expect(result.warnings.some((w) => w.startsWith('The route stalled'))).toBe(true);
  });

  it('is not the forecast ending when the gap is in the middle of it', () => {
    // No wind for hours 10 to 14, forecast to 48: a hole, not the end.
    const holed: WindSampler = (_lat, _lon, timeMs) => {
      const h = (timeMs - DEPARTURE) / HOUR;
      return h >= 10 && h <= 14 ? null : { speedKts: 14, directionDeg: 0 };
    };
    const result = routeIsochrone({
      start, destination: farEast, departure: DEPARTURE, polar,
      wind: holed,
      forecastEndsMs: DEPARTURE + 48 * HOUR
    });
    expect(result.forecastEnded).toBe(false);
    expect(result.warnings.some((w) => w.startsWith('The route stalled'))).toBe(true);
  });

  it('carries no forecast-end fields on a passage that arrives', () => {
    const result = routeIsochrone({
      start, destination: { lat: 40, lon: -67.4 }, departure: DEPARTURE, polar,
      wind: windUntil(200),
      forecastEndsMs: DEPARTURE + 200 * HOUR
    });
    expect(result.reachedDestination).toBe(true);
    expect(result.forecastEnded).toBe(false);
    expect(result.forecastEndsAt).toBeNull();
    expect(result.shortOfDestinationNm).toBeNull();
  });

  it('does not claim a route when the forecast has already ended at departure', () => {
    const result = routeIsochrone({
      start, destination: farEast, departure: DEPARTURE + 30 * HOUR, polar,
      wind: windUntil(24),
      forecastEndsMs: DEPARTURE + 24 * HOUR
    });
    expect(result.forecastEnded).toBe(false);
    expect(result.warnings.some((w) => w.startsWith('No forecast wind at the departure'))).toBe(true);
  });
});

describe('forecastEndOf', () => {
  const field = (cells: number[][][]): WindField => ({
    model: 'test',
    lats: [40, 41],
    lons: [-71, -70],
    times: cells.map((_, i) => DEPARTURE + i * HOUR),
    u: cells,
    v: cells,
    gust: cells
  });
  const full = [[1, 1], [1, 1]];

  it('is the last hour of a complete field', () => {
    expect(forecastEndOf(field([full, full, full]))).toBe(DEPARTURE + 2 * HOUR);
  });

  it('stops at the last hour with no gaps, ignoring a ragged tail', () => {
    expect(forecastEndOf(field([full, full, [[1, NaN], [1, 1]], [[NaN, NaN], [NaN, NaN]]])))
      .toBe(DEPARTURE + HOUR);
  });

  it('is null for a field with no usable hour', () => {
    expect(forecastEndOf(field([[[NaN, NaN], [NaN, NaN]]]))).toBeNull();
    expect(forecastEndOf(field([]))).toBeNull();
  });
});
