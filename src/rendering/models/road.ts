/**
 * @file src/rendering/models/road.ts
 * @brief Draw connected roads using mapped widths and elevations at shared points.
 * @author Norman
 * @description Builds asphalt, mapped sidewalks and lane markings together in one mesh batch.
 */
import type { GeoFeature } from "../../geo/types.js";
import { ASPHALT_OFFSET, junctionIncline, roadBaseHeight } from "../../geo/elevations.js";
import { MeshWriter, rgb, type V2 } from "./MeshWriter.js";
import { bridgeDeck } from "./bridgeDeck.js";

interface RoadSection {
  points: readonly V2[];
  heights: readonly number[];
  start: number;
  junction?: boolean;
  before?: V2;
  after?: V2;
}

/** Exclude proved junctions from markings and roadside pavement. The drivable surface stays continuous. */
function detailSections(points: readonly V2[], heights: readonly number[], radii?: readonly number[], includeJunctions = false): RoadSection[] {
  if (!radii?.some(r => r > 0)) return [{ points, heights, start: 0 }];
  const distances = [0];
  for (let i = 1; i < points.length; i++) {
    const [x, z] = points[i], [lastX, lastZ] = points[i - 1];
    distances.push(distances[i - 1] + Math.hypot(x - lastX, z - lastZ));
  }
  const total = distances[distances.length - 1];
  const gaps = radii.flatMap((r, i) => r > 0 ? [[distances[i] - r, distances[i] + r]] : []);
  gaps.sort((a, b) => a[0] - b[0]);
  const sections: RoadSection[] = [];
  const closed = points.length > 3 && heights[0] === heights.at(-1) &&
    Math.hypot(points[0][0] - points.at(-1)![0], points[0][1] - points.at(-1)![1]) <= .001;
  let segment = 1;
  function neighbour(index: number, distance: number, step: -1 | 1) {
    // Duplicate source nodes can sit exactly at a clearance boundary.
    while (index >= 0 && index < points.length && Math.abs(distances[index] - distance) <= .001) index += step;
    return points[index];
  }
  function add(start: number, end: number, junction = false) {
    if (end - start <= .001) return;
    const line: V2[] = [], profile: number[] = [];
    function cut(at: number) {
      const i = segment;
      const t = (at - distances[i - 1]) / (distances[i] - distances[i - 1] || 1);
      const [a, b] = points[i - 1], [x, z] = points[i];
      line.push([a + (x - a) * t, b + (z - b) * t]);
      profile.push(heights[i - 1] + (heights[i] - heights[i - 1]) * t);
    }
    while (segment < points.length - 1 && distances[segment] <= start) segment++;
    // When a cut lands on a bend, both sides need the original neighbours to
    // produce the same mitre. Wrapped ways also meet across the first node.
    const before = start === 0 && closed ? neighbour(points.length - 2, total, -1) : neighbour(segment - 1, start, -1);
    cut(start);
    while (distances[segment] < end && segment < points.length - 1) {
      line.push(points[segment]);
      profile.push(heights[segment++]);
    }
    cut(end);
    const after = end === total && closed ? neighbour(1, 0, 1) : neighbour(segment, end, 1);
    sections.push({ points: line, heights: profile, start, junction, before, after });
  }
  let from = 0;
  for (let i = 0; i < gaps.length; i++) {
    const left = Math.max(0, gaps[i][0]);
    let right = gaps[i][1];
    while (i + 1 < gaps.length && gaps[i + 1][0] <= right) right = Math.max(right, gaps[++i][1]);
    add(from, left);
    from = Math.min(right, total);
    if (includeJunctions) add(left, from, true);
  }
  add(from, total);
  return sections;
}

/** Insert only the two possible ends of a flat landing. Keep clearance markers at their original nodes. */
function approachProfile(f: GeoFeature, points: readonly V2[]) {
  const heights = points.map((_, i) => roadBaseHeight(f, i));
  const radii = f.model?.road?.junctionRadii;
  if (!f.model?.road?.estimatedApproach || !radii) return { points, heights, radii };
  const path: V2[] = [points[0]], grade = [heights[0]], clearances = [radii[0]];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i], dx = b[0] - a[0], dz = b[1] - a[1];
    const incline = junctionIncline(f, i, Math.hypot(dx, dz));
    if (incline) for (const [side, t] of incline.entries()) {
      if (t <= 0 || t >= 1) continue;
      path.push([a[0] + t * dx, a[1] + t * dz]);
      grade.push(heights[i - 1 + side]);
      clearances.push(0);
    }
    path.push(b); grade.push(heights[i]); clearances.push(radii[i]);
  }
  return { points: path, heights: grade, radii: clearances };
}

export function road(w: MeshWriter, path: readonly V2[], f: GeoFeature, detail: 0 | 1) {
  const s = f.style, recipe = f.model?.road;
  const asphalt = rgb(recipe?.paved === false ? "#b5a98e" : s.color);
  const { points, heights, radii } = approachProfile(f, path);
  // At ground level, independently mapped walking paths can run inside the estimated
  // carriageway width. Separate their drawn surfaces so the asphalt wins that overlap.
  // Fade the separation back to zero on elevated approaches to meet the deck exactly.
  const groundPath = recipe?.footway && !f.properties.bridge && f.properties.class !== "steps";
  const surfaceHeights = heights.map(h => h + ASPHALT_OFFSET -
    (groundPath ? .06 * Math.max(0, Math.min(1, (.68 - h) / .5)) : 0));
  const stairs = f.properties.class === "steps";
  const bridge = f.properties.bridge === true;
  if (recipe?.footway && (bridge || (stairs && heights.some(h => Math.abs(h - heights[0]) >= .15)))) {
    bridgeDeck(w, points, surfaceHeights, s.width, asphalt, stairs ? "stairs" : "walk", detail);
    return;
  }
  const approach = recipe?.estimatedApproach === true && !recipe.footway && !recipe.surfaceHidden &&
    surfaceHeights.some(y => y > s.elevation + ASPHALT_OFFSET + .001);
  // At reduced detail, the shader paints mapped dividers on the asphalt itself.
  // Split the surface only at proved junction clearances, independently of the lane count.
  const paintLanes = !detail && recipe?.paved && !recipe.footway && Number.isInteger(recipe.lanes) && recipe.lanes >= 2;
  const sections = paintLanes ? detailSections(points, heights, radii, true) : undefined;
  if (sections && recipe) {
    for (const section of sections) {
      const surface = section.heights === heights ? surfaceHeights : section.heights.map(h => h + ASPHALT_OFFSET);
      w.ribbon(section.points, s.width, surface, asphalt, section.junction ? 15 : 16 + recipe.lanes,
        !bridge && !approach, 0, undefined, section.start, false, section);
    }
  } else {
    w.ribbon(points, s.width, surfaceHeights, asphalt, recipe?.footway ? 0 : detail ? 14 : 15, !bridge && !approach);
  }
  if (bridge || approach) {
    // Carry the existing asphalt and mapped sidewalk on a single slab. Taking
    // the same round ends and mitres keeps the underside inside its footprint.
    const sidewalk = recipe?.sidewalk ? (recipe.sidewalkSide ?? "both") : undefined;
    bridgeDeck(w, points, surfaceHeights, s.width, asphalt, approach && !bridge ? "approach" : "motor", detail, sidewalk, s.elevation + ASPHALT_OFFSET);
    if (sidewalk) {
      const shoulders = sidewalk === "both" ? [1, -1] : [sidewalk === "left" ? 1 : -1];
      for (const side of shoulders)
        w.ribbon(points, 1.2, surfaceHeights, rgb("#9a9d96"), 0, false, side * (s.width / 2 + .6));
    }
  }
  if (recipe?.footway || !detail && !recipe?.sidewalk) return;
  const sides = recipe?.sidewalkSide === "left" ? [1] : recipe?.sidewalkSide === "right" ? [-1] : [-1, 1];
  for (const section of sections ?? detailSections(points, heights, radii)) {
    if (section.junction) continue;
    if (recipe?.sidewalk) {
      const pavementHeight = section.heights.map(h => h + .12);
      for (const side of sides)
        w.ribbon(section.points, 1.2, pavementHeight, rgb("#c4c3b6"), 0, false, side * (s.width / 2 + .6));
    }
    if (!detail || recipe?.paved === false) continue;
    // Give the shader space on both sides to filter the 10–12 cm painted stroke.
    const paintSupport = .4, paintHeight = section.heights.map(h => h + .1);
    for (let lane = 1; lane < (recipe?.lanes ?? 0); lane++)
      w.ribbon(section.points, paintSupport, paintHeight, asphalt, 5, false,
        s.width * (lane / recipe!.lanes - .5), undefined, section.start);
    if (s.width >= 5)
      for (const side of [-1, 1])
        w.ribbon(section.points, paintSupport, paintHeight, asphalt, 11, false,
          side * (s.width / 2 - .22), undefined, section.start);
  }
}
