/**
 * @file geo/routeSurface.ts
 * @brief Match route geometry to mapped road surfaces and recover rounded coordinates from annotated edges.
 * @author Norman
 */
import { distance, localFrame } from "./math.js";
import { ASPHALT_OFFSET, gradeFraction, junctionIncline, roadBaseHeight } from "./elevations.js";
import { geometry, validateFeature } from "./validation.js";
import { blockedByBuilding, buildingVolume, isRouteBuilding, type BuildingVolume } from "./routeBuilding.js";
import type { GeoFeature, Position, RouteData, RouteSurfaceState } from "./types.js";

type XY = readonly [number, number];
type Segment = { a: XY; b: XY; h0: number; h1: number; width: number; hidden: boolean; incline?: readonly [number, number]; osm?: { pair: string; from: Position; to: Position } };
type GradeChange = { x: number; y: number; direction: XY; width: number };
const CELL = 50, MATCH_DISTANCE = 6, MAX_SEGMENTS = 100000, MAX_CHECKS = 250000, MAX_POINT_CHECKS = 512, MAX_POINTS = 10000;
const MAX_ROAD_CELLS = 256, MAX_PRECISION_CHECKS = 30000;
const pairKey = (a: number, b: number) => a < b ? `${a}:${b}` : `${b}:${a}`;
const dot = (a: XY, b: XY) => a[0] * b[0] + a[1] * b[1];
const unit = (a: XY, b: XY): XY => {
  const dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy) || 1;
  return [dx / length, dy / length];
};

/** Rows touched by a long diagonal within one grid column, including the match
 * distance on both axes. This covers both endpoints and roads along cell edges. */
function roadRowsInColumn(a: XY, b: XY, column: number): [number, number] {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const t = (x: number) => Math.max(0, Math.min(1, (x - a[0]) / dx));
  const first = a[1] + dy * t(column * CELL - MATCH_DISTANCE);
  const last = a[1] + dy * t((column + 1) * CELL + MATCH_DISTANCE);
  return [Math.floor((Math.min(first, last) - MATCH_DISTANCE) / CELL),
    Math.floor((Math.max(first, last) + MATCH_DISTANCE) / CELL)];
}

/** Find the stretch of a route edge that runs along a road. A short tunnel or slope
 * can fall between samples taken 10 m apart. */
function corridorOverlap(a: XY, b: XY, s: Segment): readonly [number, number] | undefined {
  const direction = unit(s.a, s.b), edge = unit(a, b);
  if (Math.abs(dot(direction, edge)) < 0.866) return;
  const halfWidth = Math.min(MATCH_DISTANCE, (s.width - 0.8) / 2);
  if (halfWidth < 0) return;
  const length = Math.hypot(s.b[0] - s.a[0], s.b[1] - s.a[1]);
  const start: XY = [a[0] - s.a[0], a[1] - s.a[1]], delta: XY = [b[0] - a[0], b[1] - a[1]];
  let lo = 0, hi = 1;
  for (const [value, change, min, max] of [
    [dot(start, direction), dot(delta, direction), 0, length],
    [start[0] * direction[1] - start[1] * direction[0], delta[0] * direction[1] - delta[1] * direction[0], -halfWidth, halfWidth],
  ]) {
    if (Math.abs(change) < 1e-10) { if (value < min || value > max) return; }
    else {
      const first = (min - value) / change, last = (max - value) / change;
      lo = Math.max(lo, Math.min(first, last)); hi = Math.min(hi, Math.max(first, last));
      if (hi <= lo) return;
    }
  }
  if ((hi - lo) * Math.hypot(delta[0], delta[1]) > 0.01) return [lo, hi];
}

function heightAt(s: Segment, p: XY) {
  const dx = s.b[0] - s.a[0], dy = s.b[1] - s.a[1];
  const t = Math.max(0, Math.min(1, ((p[0] - s.a[0]) * dx + (p[1] - s.a[1]) * dy) / (dx * dx + dy * dy)));
  return s.h0 + (s.h1 - s.h0) * gradeFraction(t, s.incline);
}

/** Rebuild the index when the road data changes and reuse it as the camera moves.
 * Heights based on OSM layers are estimates. Where roads overlap at different heights,
 * a matching road node pair can identify which road the route follows. */
export class RoadSurfaceIndex {
  private frame: ReturnType<typeof localFrame>;
  private cells = new Map<string, Segment[]>();
  private gradeChanges = new Map<string, GradeChange[]>();
  private buildings = new Map<string, BuildingVolume[]>();
  private largeBuildings: BuildingVolume[] = [];
  private incomplete = false;
  constructor(roads: readonly GeoFeature[], origin: Position) {
    this.frame = localFrame(origin);
    let count = 0, memberships = 0, buildingVertices = 0;
    outer: for (const input of roads) {
      if (isRouteBuilding(input) && input.geometry.type === "Polygon") {
        buildingVertices += input.geometry.coordinates.reduce((n, ring) => n + ring.length, 0);
        if (buildingVertices > MAX_SEGMENTS) { this.incomplete = true; break; }
        const volume = buildingVolume(validateFeature(input), this.frame.project);
        const b = volume.bounds, x0 = Math.floor(b.west / CELL), x1 = Math.floor(b.east / CELL);
        const y0 = Math.floor(b.south / CELL), y1 = Math.floor(b.north / CELL);
        if ((x1 - x0 + 1) * (y1 - y0 + 1) > 256) {
          if (this.largeBuildings.length >= 64) { this.incomplete = true; break; }
          this.largeBuildings.push(volume);
        } else for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
          if (++memberships > 500000) { this.incomplete = true; break outer; }
          const key = `${x}:${y}`, bucket = this.buildings.get(key) ?? [];
          bucket.push(volume); this.buildings.set(key, bucket);
        }
        continue;
      }
      if (input.layer !== "roads" || input.model?.kind !== "road") continue;
      const f = validateFeature(input);
      if (f.geometry.type !== "LineString" || f.model?.road?.footway) continue;
      const points = f.geometry.coordinates.map(this.frame.project);
      const nodes = f.model?.road?.nodeIds;
      for (let i = 1; i < points.length; i++) {
        if (++count > MAX_SEGMENTS) { this.incomplete = true; break outer; }
        const a = points[i - 1], b = points[i];
        const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (length < 0.001) continue;
        // Draw the route 0.14 m above the asphalt.
        const height = (n: number) => roadBaseHeight(f, n) + ASPHALT_OFFSET + 0.14;
        const segment: Segment = { a, b, h0: height(i - 1), h1: height(i), width: f.style.width, hidden: f.model?.road?.surfaceHidden === true,
          incline: junctionIncline(f, i, length),
          ...(nodes ? { osm: { pair: pairKey(nodes[i - 1], nodes[i]), from: f.geometry.coordinates[i - 1], to: f.geometry.coordinates[i] } } : {}) };
        if (segment.incline) {
          const direction = unit(a, b);
          for (const t of segment.incline) {
            if (t <= 0 || t >= 1) continue;
            const x = a[0] + t * (b[0] - a[0]), y = a[1] + t * (b[1] - a[1]);
            const key = Math.floor(x / CELL) + ":" + Math.floor(y / CELL);
            const bends = this.gradeChanges.get(key) ?? [];
            bends.push({ x, y, direction, width: segment.width });
            this.gradeChanges.set(key, bends);
          }
        }
        const x0 = Math.floor((Math.min(a[0], b[0]) - MATCH_DISTANCE) / CELL), x1 = Math.floor((Math.max(a[0], b[0]) + MATCH_DISTANCE) / CELL);
        const y0 = Math.floor((Math.min(a[1], b[1]) - MATCH_DISTANCE) / CELL), y1 = Math.floor((Math.max(a[1], b[1]) + MATCH_DISTANCE) / CELL);
        const columns = x1 - x0 + 1, rows = y1 - y0 + 1;
        if (Math.max(columns, rows) > MAX_ROAD_CELLS) { this.incomplete = true; break outer; }
        const wideBounds = columns * rows > MAX_ROAD_CELLS;
        let cells = 0;
        for (let x = x0; x <= x1; x++) {
          const [bottom, top] = wideBounds && a[0] !== b[0]
            ? roadRowsInColumn(a, b, x) : [y0, y1];
          cells += top - bottom + 1;
          if (cells > MAX_ROAD_CELLS) { this.incomplete = true; break outer; }
          for (let y = bottom; y <= top; y++) {
            if (++memberships > 500000) { this.incomplete = true; break outer; }
            const key = `${x}:${y}`, bucket = this.cells.get(key) ?? [];
            bucket.push(segment); this.cells.set(key, bucket);
          }
        }
      }
    }
  }
  /** A five-decimal polyline can put two consecutive vertices on opposite sides
   * of a straight centreline. Only restore a mapped vertex when an annotated
   * edge reproduces two consecutive input coordinates at their original precision. */
  private recoverRoundedVertices(route: RouteData, pairs: ReadonlySet<string>): readonly Position[] {
    const path = route.positions;
    if (route.coordinatePrecision !== 5 || !pairs.size) return path;
    const matches = (mapped: Position, encoded: Position) =>
      Math.round(mapped[0] * 1e5) / 1e5 === encoded[0] && Math.round(mapped[1] * 1e5) / 1e5 === encoded[1];
    let remainingChecks = MAX_PRECISION_CHECKS;
    return path.map((point, index) => {
      if (index === 0 || index === path.length - 1 || remainingChecks <= 0) return point;
      const [x, y] = this.frame.project(point);
      const bucket = this.cells.get(Math.floor(x / CELL) + ":" + Math.floor(y / CELL));
      if (!bucket || bucket.length > MAX_POINT_CHECKS || (remainingChecks -= bucket.length) < 0) return point;
      let match: Position | undefined;
      const previous = path[index - 1], next = path[index + 1];
      for (const { osm } of bucket) {
        if (!osm || !pairs.has(osm.pair)) continue;
        // A sub-metre edge may collapse to a single encoded point. Its two
        // ends cannot identify which side of that point the route travelled.
        const from = matches(osm.from, point), to = matches(osm.to, point);
        if (from && to) return point;
        if (!from && !to) continue;
        const adjacent = from ? osm.to : osm.from;
        if (!matches(adjacent, previous) && !matches(adjacent, next)) continue;
        const candidate = from ? osm.from : osm.to;
        if (match && (match[0] !== candidate[0] || match[1] !== candidate[1])) return point;
        match = candidate;
      }
      return match ?? point;
    });
  }
  private sampleLandings(positions: Position[], remaining: number) {
    const result = [positions[0]];
    let a = this.frame.project(positions[0]), checks = 0;
    for (let i = 1; i < positions.length; i++) {
      const b = this.frame.project(positions[i]), dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy);
      const cuts: number[] = [];
      const x0 = Math.floor((Math.min(a[0], b[0]) - MATCH_DISTANCE) / CELL);
      const x1 = Math.floor((Math.max(a[0], b[0]) + MATCH_DISTANCE) / CELL);
      const y0 = Math.floor((Math.min(a[1], b[1]) - MATCH_DISTANCE) / CELL);
      const y1 = Math.floor((Math.max(a[1], b[1]) + MATCH_DISTANCE) / CELL);
      if (remaining && length > .01 && checks < MAX_CHECKS && (x1 - x0 + 1) * (y1 - y0 + 1) <= 16) {
        for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
          const bends = this.gradeChanges.get(x + ":" + y);
          if (!bends || bends.length > MAX_POINT_CHECKS || (checks += bends.length) > MAX_CHECKS) continue;
          for (const bend of bends) {
            const [ex, ey] = bend.direction, along = dx * ex + dy * ey;
            if (Math.abs(along) < .866 * length) continue;
            const rx = bend.x - a[0], ry = bend.y - a[1], t = (rx * ex + ry * ey) / along;
            if (t * length <= .01 || (1 - t) * length <= .01) continue;
            const offset = Math.hypot(dx * t - rx, dy * t - ry);
            if (offset <= Math.min(MATCH_DISTANCE, bend.width / 2)) cuts.push(t);
          }
        }
      }
      cuts.sort((left, right) => left - right);
      let last = 0;
      for (const t of cuts) {
        if (!remaining || (t - last) * length <= .01) continue;
        result.push(this.frame.unproject(a[0] + dx * t, a[1] + dy * t));
        last = t; remaining--;
      }
      result.push(positions[i]); a = b;
    }
    return result;
  }
  resolve(route: RouteData): RouteData {
    if (route.positions.length > MAX_POINTS) throw new Error("Route surface matching supports at most 10,000 points; split longer routes first.");
    geometry({ type: "LineString", coordinates: route.positions });
    if (this.incomplete || (route.nodePairs?.length ?? 0) > 200000) {
      // An unchecked road or node pair could belong to a tunnel or bridge. Hide these edges.
      return { ...route, elevations: undefined, widths: undefined,
        segmentMask: Array.from({ length: route.positions.length - 1 }, () => false),
        segmentStates: Array.from({ length: route.positions.length - 1 }, () => "limited"),
        surfaceMatch: { matched: 0, unknown: route.positions.length, ambiguous: 0, truncated: true } };
    }
    // Match consecutive route nodes in either order. Keep all original turns and endpoints.
    const pairs = new Set((route.nodePairs ?? []).map(([a, b]) => pairKey(a, b)));
    const path = this.recoverRoundedVertices(route, pairs);
    let remaining = MAX_POINTS - path.length;
    const lengths = path.slice(1).map((p, i) => distance(path[i], p));
    // Aim for gaps of at most 10 m. Increase the spacing only to stay within the point limit.
    const insertions = (step: number) => lengths.reduce((total, length) => total + Math.max(0, Math.ceil(length / step) - 1), 0);
    let step = 10;
    if (insertions(step) > remaining) {
      let low = step, high = lengths.reduce((longest, length) => Math.max(longest, length), step);
      for (let i = 0; i < 40; i++) {
        const middle = (low + high) / 2;
        if (insertions(middle) > remaining) low = middle; else high = middle;
      }
      step = high;
    }
    let positions: Position[] = [path[0]];
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1], b = path[i];
      const parts = Math.min(remaining, Math.max(0, Math.ceil(lengths[i - 1] / step) - 1)) + 1;
      for (let j = 1; j < parts; j++) positions.push([a[0] + (b[0] - a[0]) * j / parts, a[1] + (b[1] - a[1]) * j / parts]);
      remaining -= parts - 1;
      positions.push(b);
    }
    // Sample the exact transition onto a landing. A straight chord between two ordinary
    // 10 m height samples can otherwise dip through the convex crest of an approach.
    if (this.gradeChanges.size && remaining > 0) positions = this.sampleLandings(positions, remaining);
    const points = positions.map(this.frame.project);
    const elevations: number[] = [], widths: number[] = [];
    const states: ("matched" | "hidden" | "unknown" | "ambiguous" | "limited")[] = [];
    const selected: (Segment | undefined)[] = [];
    let checks = 0, matched = 0, ambiguous = 0, unknown = 0, truncated = false;
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      const directions = [unit(points[Math.max(0, i - 1)], p), unit(p, points[Math.min(points.length - 1, i + 1)])];
      const candidates: { height: number; width: number; distance: number; exact: boolean; score: number; segment: Segment }[] = [];
      const bucket = this.cells.get(`${Math.floor(p[0] / CELL)}:${Math.floor(p[1] / CELL)}`) ?? [];
      // Skip a cell if we cannot check every candidate. An unchecked road could pass above or below this one.
      const limited = bucket.length > MAX_POINT_CHECKS || checks + bucket.length > MAX_CHECKS;
      if (limited) truncated = true;
      for (const s of limited ? [] : bucket) {
        checks++;
        const direction = unit(s.a, s.b), alignment = Math.max(...directions.map(d => Math.abs(dot(d, direction))));
        if (alignment < 0.866) continue; // Ignore roads that cross the route at a steep angle.
        const dx = s.b[0] - s.a[0], dy = s.b[1] - s.a[1];
        const t = Math.max(0, Math.min(1, ((p[0] - s.a[0]) * dx + (p[1] - s.a[1]) * dy) / (dx * dx + dy * dy)));
        const d = Math.hypot(p[0] - s.a[0] - t * dx, p[1] - s.a[1] - t * dy);
        const width = Math.min(3, s.width - 2 * d - 0.4);
        if (d > MATCH_DISTANCE || width < 0.4) continue;
        const exact = !!s.osm && pairs.has(s.osm.pair);
        candidates.push({ height: s.h0 + (s.h1 - s.h0) * gradeFraction(t, s.incline), width, distance: d, exact, score: d + (1 - alignment) * 2 - (exact ? 10 : 0), segment: s });
      }
      candidates.sort((a, b) => a.score - b.score);
      const best = candidates[0];
      const conflict = best && candidates.some(c => c.exact === best.exact && c.distance <= best.distance + 1.5 && (Math.abs(c.height - best.height) > 1 || c.segment.hidden !== best.segment.hidden));
      if (best && !conflict) {
        elevations.push(best.height); widths.push(best.width); matched++;
        states.push(best.segment.hidden ? "hidden" : "matched"); selected.push(best.segment);
      } else {
        // Use a flat drawing height while the actual height is unknown.
        elevations.push(0.4); widths.push(2.5);
        states.push(limited ? "limited" : conflict ? "ambiguous" : "unknown"); selected.push(undefined);
        if (conflict) ambiguous++; else unknown++;
      }
    }
    const segmentStates: RouteSurfaceState[] = states.slice(1).map((state, i) => {
      const previous = states[i];
      if (state === "limited" || previous === "limited") return "limited";
      if (state === "ambiguous" || previous === "ambiguous") return "ambiguous";
      if (state === "hidden" || previous === "hidden") return "hidden";
      if (state !== previous) return "transition";
      if (state === "unknown") return "unknown";
      if (Math.abs(elevations[i] - elevations[i + 1]) <= 1) return "surface";
      // Bridge a height change over 1 m only if a mapped road segment spans both heights.
      return [selected[i], selected[i + 1]].some(s => s && Math.min(s.h0, s.h1) - 0.25 <= Math.min(elevations[i], elevations[i + 1]) && Math.max(s.h0, s.h1) + 0.25 >= Math.max(elevations[i], elevations[i + 1])) ? "surface" : "transition";
    });
    // Check between samples for hidden roads or changes in height. Hide edges we cannot finish checking.
    let buildingChecks = 0;
    const spendBuilding = (n: number) => (buildingChecks += n) <= MAX_CHECKS;
    const exact = (s: Segment) => !!s.osm && pairs.has(s.osm.pair);
    for (let i = 0; i < segmentStates.length; i++) {
      if (segmentStates[i] !== "surface" && segmentStates[i] !== "unknown") continue;
      const a = points[i], b = points[i + 1];
      const x0 = Math.floor(Math.min(a[0], b[0]) / CELL), x1 = Math.floor(Math.max(a[0], b[0]) / CELL);
      const y0 = Math.floor(Math.min(a[1], b[1]) / CELL), y1 = Math.floor(Math.max(a[1], b[1]) / CELL);
      if ((x1 - x0 + 1) * (y1 - y0 + 1) > 256) { segmentStates[i] = "limited"; truncated = true; continue; }
      const candidates = new Set<Segment>();
      const solids = new Set<BuildingVolume>();
      let limited = false;
      scan: for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
        const key = `${x}:${y}`;
        if (segmentStates[i] === "surface") {
          const buildings = this.buildings.get(key);
          if (buildings) {
            if (!spendBuilding(buildings.length)) { limited = true; break scan; }
            for (const building of buildings) solids.add(building);
          }
        }
        const bucket = this.cells.get(key) ?? [];
        if (bucket.length > MAX_POINT_CHECKS || checks + bucket.length > MAX_CHECKS) { limited = true; break scan; }
        checks += bucket.length;
        bucket.forEach(s => candidates.add(s));
      }
      if (limited) { segmentStates[i] = "limited"; truncated = true; continue; }
      const spans = Array.from(candidates, s => ({ s, range: corridorOverlap(a, b, s) })).filter(row => row.range !== undefined);
      const someSpan = (predicate: (row: typeof spans[number]) => boolean) => {
        for (const row of spans) {
          if (++checks > MAX_CHECKS) { limited = true; return false; }
          if (predicate(row)) return true;
        }
        return false;
      };
      for (const { s, range } of spans) {
        const t = (range![0] + range![1]) / 2;
        const p: XY = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
        const expected = elevations[i] + (elevations[i + 1] - elevations[i]) * t;
        if (!s.hidden && Math.abs(heightAt(s, p) - expected) <= 1) continue;
        // Ignore a competing road only if a route node pair identifies a visible road at this point and height.
        if (!exact(s) && someSpan(other => !other.s.hidden && exact(other.s) && other.range![0] <= t && other.range![1] >= t && Math.abs(heightAt(other.s, p) - expected) <= 1)) continue;
        if (limited) break;
        const competing = someSpan(other => other.s !== s && other.range![0] <= t && other.range![1] >= t && exact(other.s) === exact(s) && (other.s.hidden !== s.hidden || Math.abs(heightAt(other.s, p) - heightAt(s, p)) > 1));
        segmentStates[i] = s.hidden && !competing ? "hidden" : "ambiguous";
        break;
      }
      if (limited) { segmentStates[i] = "limited"; truncated = true; }
      if (segmentStates[i] === "surface" && (solids.size || this.largeBuildings.length)) {
        for (const building of this.largeBuildings) solids.add(building);
        const eye = (elevation: number) => Math.max(-1000, Math.min(1000, elevation)) + 1.8;
        for (const volume of solids) {
          const conflict = blockedByBuilding(volume, a, b, eye(elevations[i]), eye(elevations[i + 1]), spendBuilding);
          if (conflict) {
            segmentStates[i] = conflict;
            if (conflict === "limited") truncated = true;
            break;
          }
        }
      }
    }
    const segmentMask = segmentStates.map(state => state === "surface" || state === "unknown");
    return { ...route, positions, elevations, widths, segmentMask, segmentStates,
      surfaceMatch: { matched, ambiguous, unknown, hidden: states.filter(state => state === "hidden").length, truncated } };
  }
}
