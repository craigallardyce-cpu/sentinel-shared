import type { Bounds } from './windField.js';
import { type RouteOptions, type RouteResult } from './routing.js';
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
export interface FollowRouteOptions extends Omit<RouteOptions, 'start' | 'destination' | 'headingResolutionDeg' | 'sectorWidthDeg' | 'manoeuvrePenaltyMinutes' | 'maxOffCourseDeg' | 'retainFronts' | 'frontIntervalSteps'> {
    /** The route, in the order it will be run. At least two different positions. */
    waypoints: RouteWaypoint[];
}
/**
 * The forecast area a route needs: every waypoint, not only its two ends, since
 * a route round an island can reach well outside the box its ends make.
 * Longitudes run past 180 where the route crosses it, as `boundsForPassage` does.
 */
export declare function boundsForRoute(waypoints: Array<{
    lat: number;
    lon: number;
}>, marginDeg?: number): Bounds;
export declare function followRoute(options: FollowRouteOptions): RouteResult;
