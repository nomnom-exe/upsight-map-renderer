/** Test the preview camera against solid procedural walls in local metres. */
import { extentOf } from "./math.js";
import type { Extent, GeoFeature, Position } from "./types.js";

export function isRouteBuilding(f: GeoFeature) {
  if (f.model?.kind !== "building" || f.geometry.type !== "Polygon") return false;
  if (f.model.family === "canopy" || f.model.family === "parking") return false;
  // A packaged review count of zero means the provider audited the footprint.
  // Generic providers can supply a footprint without an offline clearance audit.
  return typeof f.properties.datasetId !== "string" || f.properties.clearanceReviewCount !== 0;
}

export interface BuildingVolume {
  rings: Position[][];
  bounds: Extent;
  bottom: number;
  top: number;
  vertices: number;
}
export function buildingVolume(f: GeoFeature, project: (p: Position) => Position): BuildingVolume {
  if (f.geometry.type !== "Polygon") throw new Error("Building volume requires a polygon");
  const rings = f.geometry.coordinates.map(ring => ring.map(project));
  const roof = f.model?.roof;
  // Only the full footprint below the eaves is known to be solid for pitched roofs.
  const roofHeight = roof && roof.shape !== "flat" ? roof.height : 0;
  return { rings, bounds: extentOf(rings[0]), bottom: f.style.elevation,
    top: f.style.elevation + f.style.height - roofHeight,
    vertices: rings.reduce((total, ring) => total + ring.length, 0) };
}

function insideWalls(x: number, y: number, rings: Position[][]) {
  let inside = false;
  for (const ring of rings) for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[j], b = ring[i], vx = b[0] - a[0], vy = b[1] - a[1];
    const t = Math.max(0, Math.min(1, ((x - a[0]) * vx + (y - a[1]) * vy) / (vx * vx + vy * vy || 1)));
    const dx = x - a[0] - t * vx, dy = y - a[1] - t * vy;
    if (dx * dx + dy * dy <= .15 * .15) return false;
    if ((a[1] > y) !== (b[1] > y) && x < a[0] + (y - a[1]) * vx / vy) inside = !inside;
  }
  return inside;
}

/** A short building or courtyard may sit entirely between two route samples. */
export function blockedByBuilding(volume: BuildingVolume, a: Position, b: Position,
  eye0: number, eye1: number, spend: (operations: number) => boolean): "ambiguous" | "limited" | undefined {
  const { bounds, bottom, top, rings, vertices } = volume;
  if (Math.min(a[0], b[0]) > bounds.east || Math.max(a[0], b[0]) < bounds.west ||
      Math.min(a[1], b[1]) > bounds.north || Math.max(a[1], b[1]) < bounds.south ||
      Math.min(eye0, eye1) >= top - .05 || Math.max(eye0, eye1) <= bottom + .05) return;
  const dx = b[0] - a[0], dy = b[1] - a[1], dz = eye1 - eye0, length = Math.hypot(dx, dy);
  let enter = 0, leave = 1;
  if (Math.abs(dz) > 1e-9) {
    const t0 = (bottom + .05 - eye0) / dz, t1 = (top - .05 - eye0) / dz;
    enter = Math.max(0, Math.min(t0, t1)); leave = Math.min(1, Math.max(t0, t1));
  }
  if ((leave - enter) * length < .3 || top - bottom <= .1) return;
  const cuts = [enter, leave];
  if (!spend(vertices)) return "limited";
  for (const ring of rings) for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const start = ring[j], end = ring[i];
    const vx = end[0] - start[0], vy = end[1] - start[1], det = dx * vy - dy * vx;
    if (Math.abs(det) < 1e-9) continue;
    const cx = start[0] - a[0], cy = start[1] - a[1];
    const along = (cx * vy - cy * vx) / det, across = (cx * dy - cy * dx) / det;
    if (along > enter && along < leave && across >= 0 && across <= 1) cuts.push(along);
  }
  cuts.sort((x, y) => x - y);
  for (let i = 1; i < cuts.length; i++) {
    if ((cuts[i] - cuts[i - 1]) * length < .3) continue;
    if (!spend(vertices)) return "limited";
    const t = (cuts[i] + cuts[i - 1]) * .5;
    if (insideWalls(a[0] + dx * t, a[1] + dy * t, rings)) return "ambiguous";
  }
}
