import { describe, expect, it } from 'vitest';
import { followRoute, boundsForRoute } from '../src/followRoute.js';
import { distanceNm } from '../src/routing.js';
import { GENERIC_POLARS } from '../src/polars.js';
import { powerPolar } from '../src/powerPerformance.js';
import { createObstacleField, userZone, landZones } from '../src/obstacles.js';

const T0 = Date.UTC(2026, 5, 1, 12);
const H = 3_600_000;
const polar = GENERIC_POLARS.cruisingMonohull;
const windFrom = (directionDeg: number, speedKts = 15) => () => ({ speedKts, directionDeg });
// North, then east, then north: the ends are nowhere near the line between.
const dogleg = [
  { lat: 17, lon: -62, name: 'Harbour' },
  { lat: 17.5, lon: -62 },
  { lat: 17.5, lon: -61, name: 'Point' },
  { lat: 18, lon: -61 }
];
const routeNm = dogleg.slice(1).reduce(
  (t, w, i) => t + distanceNm(dogleg[i].lat, dogleg[i].lon, w.lat, w.lon), 0);
const base = { waypoints: dogleg, departure: T0, polar, wind: windFrom(135) };
const power = {
  propulsion: 'power' as const,
  polar: powerPolar({ economicSpeedKts: 8, fuelLitresPerHour: 10, tankLitres: 1000 } as never)
};
const said = (r: { warnings: string[] }, text: string) => r.warnings.some((w) => w.includes(text));

describe('followRoute', () => {
  it('passes through every waypoint in order, and covers the length of the route', () => {
    const r = followRoute(base);
    expect(r.reachedDestination).toBe(true);
    const hit = r.legs.filter((l) => l.waypointIndex !== undefined);
    expect(hit.map((l) => l.waypointIndex)).toEqual([0, 1, 2, 3]);
    hit.forEach((l, i) => {
      expect(l.lat).toBeCloseTo(dogleg[i].lat, 6);
      expect(l.lon).toBeCloseTo(dogleg[i].lon, 6);
    });
    expect(r.distanceNm).toBeCloseTo(routeNm, 0);
  });

  it('stays on the line between waypoints', () => {
    const r = followRoute({ ...base, waypoints: dogleg.slice(0, 2) });
    for (const l of r.legs) expect(l.lon).toBeCloseTo(-62, 5);
  });

  it('under power takes the route length over the cruising speed', () => {
    const r = followRoute({ ...base, ...power });
    expect(r.etaHours).toBeCloseTo(routeNm / 8, 1);
    expect(r.legs.slice(1).every((l) => l.motoring && l.manoeuvre === null)).toBe(true);
  });

  it('beats up a leg to windward: slower than reaching along it, and says so', () => {
    const north = dogleg.slice(0, 2);
    const beat = followRoute({ ...base, waypoints: north, wind: windFrom(0) });
    const reach = followRoute({ ...base, waypoints: north, wind: windFrom(90) });
    expect(beat.reachedDestination).toBe(true);
    expect(beat.etaHours).toBeGreaterThan(reach.etaHours * 1.2);
    expect(beat.legs[1].twaDeg).toBeGreaterThan(25);
    expect(beat.legs.every((l) => l.manoeuvre === null)).toBe(true);
    expect(said(beat, 'tacking or gybing')).toBe(true);
    expect(said(reach, 'tacking or gybing')).toBe(false);
  });

  it('names the dark hours a no-sail-changes rule would have refused', () => {
    const r = followRoute({
      ...base, waypoints: [{ lat: 17, lon: -62 }, { lat: 19, lon: -62 }], wind: windFrom(0),
      nightManoeuvre: { tackPenaltyMinutes: Infinity, gybePenaltyMinutes: Infinity }
    });
    expect(said(r, 'in the dark')).toBe(true);
  });

  it('holds the line across a stream, and gains from a fair one', () => {
    const north = dogleg.slice(0, 2);
    const run = (setDeg: number) =>
      followRoute({ ...base, ...power, waypoints: north, currents: () => ({ speedKts: 2, setDeg }) });
    const across = run(90);
    for (const l of across.legs) expect(l.lon).toBeCloseTo(-62, 5);
    // sqrt(8^2 - 2^2) = 7.75 made good, steering up into the stream.
    expect(across.legs[1].groundSpeedKts).toBeCloseTo(7.75, 1);
    expect(across.legs[1].headingDeg).toBeGreaterThan(340);
    expect(run(0).legs[1].groundSpeedKts).toBeCloseTo(10, 1);
    expect(run(180).legs[1].groundSpeedKts).toBeCloseTo(6, 1);
  });

  it('waits out a calm, then carries on; with an engine it does not wait', () => {
    const wind = (_a: number, _b: number, t: number) =>
      ({ speedKts: t < T0 + 5 * H ? 0 : 15, directionDeg: 135 });
    const r = followRoute({ ...base, wind });
    expect(r.reachedDestination).toBe(true);
    expect(said(r, 'no headway along the route for about 5 hours')).toBe(true);
    const engine = followRoute({ ...base, wind, motoring: { speedKts: 6, enduranceHours: 40 } });
    expect(engine.etaHours).toBeLessThan(r.etaHours);
    expect(engine.motoringHours).toBeGreaterThan(0);
  });

  it('does not motor past its endurance', () => {
    const r = followRoute({ ...base, wind: windFrom(0, 0), maxHours: 48, motoring: { speedKts: 6, enduranceHours: 3.5 } });
    expect(r.motoringHours).toBeCloseTo(3.5, 1);
    expect(r.reachedDestination).toBe(false);
  });

  it('stops where the sea is over the limit, naming the waypoint ahead', () => {
    const waves = (_a: number, lon: number) => ({ heightM: lon > -61.5 ? 4 : 1, directionDeg: 135, periodS: 8 });
    const r = followRoute({ ...base, waves, maxWaveHeightM: 2 });
    expect(r.reachedDestination).toBe(false);
    expect(said(r, 'stops before Point')).toBe(true);
    expect(followRoute({ ...base, waves }).reachedDestination).toBe(true);
  });

  it('ends at the end of the forecast, with the distance left along the route', () => {
    const endsMs = T0 + 6 * H;
    const wind = (_a: number, _b: number, t: number) => (t > endsMs ? null : { speedKts: 15, directionDeg: 135 });
    const r = followRoute({ ...base, wind, forecastEndsMs: endsMs });
    expect(r.forecastEnded).toBe(true);
    expect(r.distanceNm + (r.shortOfDestinationNm ?? 0)).toBeCloseTo(routeNm, -0.5);
    expect(r.warnings.some((w) => w.startsWith('The wind forecast ends'))).toBe(true);
  });

  it('stops where the fuel does', () => {
    const r = followRoute({ ...base, ...power, fuel: { litresPerHour: 10, usableLitres: 50 } });
    expect(r.ranOutOfFuel).toBe(true);
    expect(r.etaHours).toBeCloseTo(5, 1);
  });

  it('plans through land and no-go zones it was drawn across, and names the legs first', () => {
    const square = [[-62.1, 17.2], [-61.9, 17.2], [-61.9, 17.3], [-62.1, 17.3], [-62.1, 17.2]].flat();
    const obstacles = createObstacleField([
      ...landZones([[square]]),
      userZone('z', 'Reef', [[17.4, -61.6], [17.6, -61.6], [17.6, -61.4], [17.4, -61.4]])!
    ]);
    const r = followRoute({ ...base, obstacles });
    expect(r.reachedDestination).toBe(true);
    expect(r.warnings[0]).toContain('coastline outline, which is coarse close to shore: Harbour to WP 2');
    expect(r.warnings[0]).toContain('no-go zone you marked: WP 2 to Point (Reef)');
  });

  it('ignores repeated waypoints and refuses a route with nowhere to go', () => {
    expect(followRoute({ ...base, waypoints: [dogleg[0], ...dogleg] }).reachedDestination).toBe(true);
    expect(() => followRoute({ ...base, waypoints: [dogleg[0], dogleg[0]] })).toThrow();
  });
});

describe('boundsForRoute', () => {
  it('covers every waypoint, not only the ends', () => {
    expect(boundsForRoute([{ lat: 10, lon: 0 }, { lat: 20, lon: 15 }, { lat: 10, lon: 1 }]))
      .toEqual({ north: 22, south: 8, west: -2, east: 17 });
  });
  it('takes the short way over the 180th meridian, in either direction', () => {
    const want = { north: -12, south: -20, west: 176, east: 190 };
    expect(boundsForRoute([{ lat: -18, lon: 178 }, { lat: -14, lon: -172 }])).toEqual(want);
    expect(boundsForRoute([{ lat: -14, lon: -172 }, { lat: -18, lon: 178 }])).toEqual(want);
  });
});
