import { isNightAt } from './sun.js';
import type { Bounds } from './windField.js';
import {
  WITHIN_FORECAST,
  angleBetween,
  bearingDeg,
  buildLegs,
  conditionsFor,
  currentWarnings,
  destinationPoint,
  distanceNm,
  motoringWarnings,
  powerWarnings,
  propulsionReport,
  relativeSide,
  seaStateWarnings,
  totalDistance,
  verb,
  worstCurrent,
  worstSeas,
  type Node,
  type RouteOptions,
  type RouteResult
} from './routing.js';

/**
 * A passage along a route the skipper has already drawn.
 *
 * `routeIsochrone` answers "how do I get from here to there"; this answers
 * "what is it like, and how long does it take, to go the way I have chosen".
 * The line is not moved: not for wind, not around a gale, and not off the
 * coarse coastline outline, which cannot tell a harbour entrance from a beach
 * and would refuse most real routes at their first waypoint.
 *
 * Under sail the boat cannot always lie along the line. Where it cannot, or
 * where sailing angles gets there sooner, the hours are timed for tacking or
 * gybing either side of it. The track stays on the line, and the result says
 * for how long that was so.
 */

export interface RouteWaypoint {
  lat: number;
  lon: number;
  name?: string;
}

export interface FollowRouteOptions
  extends Omit<
    RouteOptions,
    | 'start'
    | 'destination'
    | 'headingResolutionDeg'
    | 'sectorWidthDeg'
    | 'manoeuvrePenaltyMinutes'
    | 'maxOffCourseDeg'
    | 'retainFronts'
    | 'frontIntervalSteps'
  > {
  /** The route, in the order it will be run. At least two different positions. */
  waypoints: RouteWaypoint[];
}

/** Headings tried at each position, in degrees. */
const HEADING_STEP_DEG = 5;
/** Making less than this along the route counts as making no headway, in knots. */
const HEADWAY_KTS = 0.1;
/** Waypoints closer together than this are the same place, in nautical miles. */
const SAME_PLACE_NM = 0.001;
/** Two headings further apart than this are tacks or gybes, not one course. */
const ONE_COURSE_DEG = 30;

/**
 * The forecast area a route needs: every waypoint, not only its two ends, since
 * a route round an island can reach well outside the box its ends make.
 * Longitudes run past 180 where the route crosses it, as `boundsForPassage` does.
 */
export function boundsForRoute(
  waypoints: Array<{ lat: number; lon: number }>,
  marginDeg = 2
): Bounds {
  let previous = waypoints[0].lon;
  let west = previous;
  let east = previous;
  let north = -90;
  let south = 90;
  for (const wp of waypoints) {
    let lon = wp.lon;
    while (lon - previous > 180) lon -= 360;
    while (lon - previous < -180) lon += 360;
    previous = lon;
    west = Math.min(west, lon);
    east = Math.max(east, lon);
    north = Math.max(north, wp.lat);
    south = Math.min(south, wp.lat);
  }
  north = Math.min(90, north + marginDeg);
  south = Math.max(-90, south - marginDeg);
  if (west < -180) {
    west += 360;
    east += 360;
  }
  if (east > 180) return { north, south, west: west - marginDeg, east: east + marginDeg };
  return {
    north,
    south,
    west: Math.max(-180, west - marginDeg),
    east: Math.min(180, east + marginDeg)
  };
}

interface Heading {
  headingDeg: number;
  twaDeg: number;
  speedKts: number;
  motoring: boolean;
  /** Speed over the ground along the route, and across it to starboard. */
  along: number;
  across: number;
}

/**
 * The best speed the boat can make along a line without leaving it.
 *
 * One heading where one does it, or two shared so their sideways parts cancel:
 * crabbing across a stream, tacking up a beat and gybing down a run are the
 * same sum. Null where no combination holds the line.
 */
function bestAlong(headings: Heading[]): { along: number; a: Heading; b: Heading; shareA: number } | null {
  let best: { along: number; a: Heading; b: Heading; shareA: number } | null = null;
  const consider = (a: Heading, b: Heading, shareA: number) => {
    const along = shareA * a.along + (1 - shareA) * b.along;
    if (!best || along > best.along + 1e-9) best = { along, a, b, shareA };
  };
  for (const h of headings) if (Math.abs(h.across) < 1e-6) consider(h, h, 1);
  for (const a of headings) {
    if (a.across <= 0) continue;
    for (const b of headings) {
      if (b.across >= 0) continue;
      consider(a, b, -b.across / (a.across - b.across));
    }
  }
  return best;
}

const listed = (items: string[]) =>
  items.length <= 3
    ? items.join('; ')
    : `${items.slice(0, 3).join('; ')}; and ${items.length - 3} more`;

const hoursText = (hours: number) => {
  const n = Math.max(1, Math.round(hours));
  return `${n} ${n === 1 ? 'hour' : 'hours'}`;
};

export function followRoute(options: FollowRouteOptions): RouteResult {
  const {
    departure,
    polar,
    wind,
    stepMinutes = 60,
    maxHours = 240,
    forecastEndsMs,
    nightManoeuvre,
    obstacles,
    waves,
    maxWaveHeightM,
    seaState,
    motoring,
    currents,
    propulsion = 'sail',
    fuel
  } = options;

  const isPower = propulsion === 'power';
  const waypoints: RouteWaypoint[] = [];
  for (const wp of options.waypoints) {
    if (!Number.isFinite(wp?.lat) || !Number.isFinite(wp?.lon)) continue;
    const last = waypoints[waypoints.length - 1];
    if (last && distanceNm(last.lat, last.lon, wp.lat, wp.lon) < SAME_PLACE_NM) continue;
    waypoints.push(wp);
  }
  if (waypoints.length < 2) throw new Error('A route needs at least two different waypoints.');

  const start = waypoints[0];
  const destination = waypoints[waypoints.length - 1];
  const nameOf = (i: number) => waypoints[i].name?.trim() || `WP ${i + 1}`;

  // Said in the chart sentence itself, which is always shown in full, because
  // these legs are planned through rather than refused.
  const landLegs: string[] = [];
  const zoneLegs: string[] = [];
  if (obstacles && obstacles.count > 0) {
    for (let i = 1; i < waypoints.length; i++) {
      const a = waypoints[i - 1];
      const b = waypoints[i];
      const zone = obstacles.blocks(a.lat, a.lon, b.lat, b.lon);
      if (!zone) continue;
      const leg = `${nameOf(i - 1)} to ${nameOf(i)}`;
      if (zone.kind === 'land') landLegs.push(leg);
      else zoneLegs.push(zone.name ? `${leg} (${zone.name})` : leg);
    }
  }
  const warnings: string[] = [
    'This passage follows your route as drawn. It was not moved for wind, sea or land, and nothing ' +
      'here knows about depths, rocks, reefs, buoyage or traffic schemes: check every leg against ' +
      `your chart before ${verb(propulsion)} it.` +
      (zoneLegs.length ? ` It crosses a no-go zone you marked: ${listed(zoneLegs)}.` : '') +
      (landLegs.length
        ? ` It touches the coastline outline, which is coarse close to shore: ${listed(landLegs)}.`
        : '')
  ];
  if (polar.generic) {
    warnings.push(
      `Timings come from a generic polar (${polar.name}), not this boat's measured performance — ` +
        'the ETA is a comparison between departure times, not a promise.'
    );
  }
  if (polar.note) warnings.push(polar.note);

  const seaLimit = Number.isFinite(maxWaveHeightM) ? (maxWaveHeightM as number) : null;
  const fuelHours =
    isPower && fuel && fuel.litresPerHour > 0 && fuel.usableLitres > 0
      ? fuel.usableLitres / fuel.litresPerHour
      : null;
  const stepHours = stepMinutes / 60;
  const endMs = departure + maxHours * 3_600_000;

  let node: Node = {
    lat: start.lat,
    lon: start.lon,
    timeMs: departure,
    parent: null,
    headingDeg: bearingDeg(start.lat, start.lon, waypoints[1].lat, waypoints[1].lon),
    twaDeg: 0,
    twsKts: 0,
    windFromDeg: 0,
    gustKts: null,
    boatSpeedKts: 0,
    distanceNm: 0,
    tackSide: 0,
    waveHeightM: null,
    waveAngleDeg: null,
    wavePeriodS: null,
    motoring: false,
    motorHours: 0,
    currentKts: null,
    currentSetDeg: null,
    groundSpeedKts: 0,
    windAgainstCurrent: false,
    waypointIndex: 0
  };

  let target = 1;
  let waveSampleCount = 0;
  let currentSampleCount = 0;
  let waitingHours = 0;
  let zigzagHours = 0;
  let zigzagRefusedHours = 0;
  let ranOutOfFuel = false;
  let forecastEnded = false;

  const remainingNm = () => {
    let total = distanceNm(node.lat, node.lon, waypoints[target].lat, waypoints[target].lon);
    for (let i = target + 1; i < waypoints.length; i++) {
      total += distanceNm(waypoints[i - 1].lat, waypoints[i - 1].lon, waypoints[i].lat, waypoints[i].lon);
    }
    return total;
  };

  while (target < waypoints.length) {
    const elapsed = (node.timeMs - departure) / 3_600_000;
    if (fuelHours !== null && elapsed >= fuelHours - 1e-6) {
      ranOutOfFuel = true;
      warnings.push(
        `The usable fuel aboard runs out after about ${Math.round(fuelHours)} hours under way, ` +
          "short of the destination. This is the vessel's range, not the weather: a different " +
          'departure will not reach it either.'
      );
      break;
    }
    if (node.timeMs >= endMs) {
      warnings.push(
        `The end of the route was not reached within ${maxHours} hours; this is as far as it got.`
      );
      break;
    }

    const sample = wind(node.lat, node.lon, node.timeMs);
    if (!sample || !Number.isFinite(sample.speedKts)) {
      if (node.parent && Number.isFinite(forecastEndsMs) && node.timeMs > (forecastEndsMs as number)) {
        forecastEnded = true;
        // The opening words are what the underway check looks for.
        warnings.push(
          `The wind forecast ends about ${Math.round(remainingNm())} nm short of the destination, so ` +
            'this passage is planned as far as the forecast reaches. Later forecasts reach further.'
        );
      } else {
        warnings.push(
          node.parent
            ? `The route stops before ${nameOf(target)}: no wind forecast covers that place and time.`
            : 'No forecast wind at the departure point and time, so no route could be started.'
        );
      }
      break;
    }

    const sea = waves ? waves(node.lat, node.lon, node.timeMs) : null;
    if (sea && Number.isFinite(sea.heightM)) {
      waveSampleCount++;
      if (seaLimit !== null && sea.heightM > seaLimit) {
        warnings.push(
          node.parent
            ? `The route stops before ${nameOf(target)}: the sea there is above the ${seaLimit} m limit ` +
                'set at the time this departure reaches it.'
            : `The sea at the departure point is already above the ${seaLimit} m limit set, so no ` +
                'passage could be started.'
        );
        break;
      }
    }
    const stream = currents ? currents(node.lat, node.lon, node.timeMs) : null;
    if (stream && Number.isFinite(stream.speedKts)) currentSampleCount++;

    const { windForSails, inSea, sailedOn, groundTrack, streamOf, seaOf } = conditionsFor(
      sample, stream, sea, polar, seaState
    );
    const to = waypoints[target];
    const track = bearingDeg(node.lat, node.lon, to.lat, to.lon);

    // The line's own bearing as well as a spread round the compass, so a boat
    // that can point straight down it is given exactly that.
    const tried = [track];
    for (let h = 0; h < 360; h += HEADING_STEP_DEG) tried.push(h);
    const headingsWith = (engineOn: boolean): Heading[] =>
      tried.flatMap((headingDeg) => {
        const twaDeg = angleBetween(headingDeg, windForSails.directionDeg);
        const sailed = sailedOn(headingDeg, twaDeg);
        const motored = engineOn ? inSea(motoring!.speedKts, headingDeg) : 0;
        // A stopped boat is a heading too: a fair stream still carries it.
        const speedKts = Math.max(sailed, motored, 0);
        const ground = groundTrack(headingDeg, speedKts);
        const off = ((ground.courseDeg - track) * Math.PI) / 180;
        const across = ground.speedKts * Math.sin(off);
        return [{
          headingDeg,
          twaDeg,
          speedKts,
          motoring: isPower || motored > sailed,
          along: ground.speedKts * Math.cos(off),
          across: Math.abs(across) < 1e-6 ? 0 : across
        }];
      });

    // The same rule the search uses: the engine rescues a calm, judged on what
    // the sails can make good, and does not shorten a beat.
    let best = bestAlong(headingsWith(false));
    let engineOn = false;
    if (!isPower && motoring && node.motorHours < motoring.enduranceHours) {
      if ((best?.along ?? 0) < (motoring.thresholdKts ?? 3)) {
        engineOn = true;
        best = bestAlong(headingsWith(true));
      }
    }

    let hours = Math.min(stepHours, (endMs - node.timeMs) / 3_600_000);
    if (fuelHours !== null) hours = Math.min(hours, fuelHours - elapsed);
    if (engineOn) hours = Math.min(hours, Math.max(1 / 60, motoring!.enduranceHours - node.motorHours));

    if (!best || best.along < HEADWAY_KTS) {
      // Nothing to be made along the line this hour: the boat waits on it.
      waitingHours += hours;
      node = {
        ...node,
        parent: node,
        timeMs: node.timeMs + hours * 3_600_000,
        headingDeg: track,
        twaDeg: angleBetween(track, windForSails.directionDeg),
        twsKts: windForSails.speedKts,
        windFromDeg: windForSails.directionDeg,
        gustKts: sample.gustKts ?? null,
        boatSpeedKts: 0,
        distanceNm: 0,
        tackSide: 0,
        ...seaOf(track),
        motoring: isPower,
        ...streamOf(),
        groundSpeedKts: 0,
        waypointIndex: undefined
      };
      continue;
    }

    const { a, b, shareA, along } = best;
    const zigzag = !isPower && angleBetween(a.headingDeg, b.headingDeg) > ONE_COURSE_DEG;
    const major = shareA >= 0.5 ? a : b;
    // One course: the heading between the two tried, which is the crab angle.
    const between = a.headingDeg + (1 - shareA) * ((((b.headingDeg - a.headingDeg) % 360) + 540) % 360 - 180);
    const headingDeg = zigzag ? major.headingDeg : (between + 360) % 360;

    const toGo = distanceNm(node.lat, node.lon, to.lat, to.lon);
    const arrives = toGo <= along * hours;
    if (arrives) hours = toGo / along;
    const covered = arrives ? toGo : along * hours;
    const point = arrives ? to : destinationPoint(node.lat, node.lon, track, covered);

    if (zigzag) {
      zigzagHours += hours;
      const rule = major.twaDeg < 90 ? nightManoeuvre?.tackPenaltyMinutes : nightManoeuvre?.gybePenaltyMinutes;
      if (rule === Infinity && isNightAt(node.lat, node.lon, node.timeMs)) zigzagRefusedHours += hours;
    }

    const underPower = major.motoring;
    node = {
      lat: point.lat,
      lon: point.lon,
      timeMs: node.timeMs + hours * 3_600_000,
      parent: node,
      headingDeg,
      twaDeg: angleBetween(headingDeg, windForSails.directionDeg),
      twsKts: windForSails.speedKts,
      windFromDeg: windForSails.directionDeg,
      gustKts: sample.gustKts ?? null,
      boatSpeedKts: shareA * a.speedKts + (1 - shareA) * b.speedKts,
      distanceNm: covered,
      // No side while tacking or gybing along the line: which tack an hour ends
      // on is unknown, so no single turn is marked from it.
      tackSide: zigzag ? 0 : relativeSide(headingDeg, windForSails.directionDeg),
      ...seaOf(headingDeg),
      motoring: underPower,
      motorHours: node.motorHours + (underPower ? hours : 0),
      ...streamOf(),
      groundSpeedKts: along,
      waypointIndex: arrives ? target : undefined
    };
    if (arrives) target++;
  }

  if (waitingHours > 0) {
    warnings.push(
      `The boat makes no headway along the route for about ${hoursText(waitingHours)}, and is shown ` +
        'waiting there until the forecast changes.'
    );
  }
  if (zigzagHours > 0) {
    warnings.push(
      `For about ${hoursText(zigzagHours)} the timing is for tacking or gybing either side of the ` +
        'route. Those turns are not drawn or counted, and they take sea room on both sides of the line.' +
        (zigzagRefusedHours > 0
          ? ` About ${hoursText(zigzagRefusedHours)} of it is in the dark, when this passage was set ` +
            'not to make those sail changes.'
          : '')
    );
  }

  const reachedDestination = target >= waypoints.length;
  const legs = buildLegs(node, polar.name, propulsion);
  return {
    reachedDestination,
    legs,
    etaHours: Math.round(((node.timeMs - departure) / 3_600_000) * 100) / 100,
    distanceNm: totalDistance(legs),
    directDistanceNm:
      Math.round(distanceNm(start.lat, start.lon, destination.lat, destination.lon) * 100) / 100,
    warnings: [
      ...warnings,
      ...seaStateWarnings(waves, waveSampleCount, null),
      ...currentWarnings(currents, currentSampleCount, legs),
      ...(isPower ? powerWarnings(fuel, legs, ranOutOfFuel) : motoringWarnings(motoring, legs))
    ],
    polarName: polar.name,
    maxWaveHeightM: worstSeas(legs),
    maxCurrentKts: worstCurrent(legs),
    fronts: [],
    ...propulsionReport(legs, propulsion, motoring, fuel, ranOutOfFuel),
    ...(forecastEnded
      ? {
          forecastEnded: true,
          forecastEndsAt: new Date(forecastEndsMs as number).toISOString(),
          shortOfDestinationNm: Math.round(remainingNm())
        }
      : WITHIN_FORECAST)
  };
}
