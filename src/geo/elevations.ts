/** @file src/geo/elevations.ts @brief Calculate road and route heights in metres. @author Norman */
import type { GeoFeature } from "./types.js";

// At the default style elevation of 0.18 m, each vertex keeps its mapped height.
export function roadBaseHeight(f: GeoFeature, vertex: number) {
  const measured = f.model?.road?.elevations?.[vertex];
  return measured === undefined ? f.style.elevation : measured + f.style.elevation - 0.18;
}
/** Fractions of an original OSM edge where its estimated incline starts and ends.
 * Limit the flat area when preserving it would push the remaining grade above 20%.
 * Already steeper source edges keep their original incline. */
export function junctionIncline(f: GeoFeature, end: number, length: number): readonly [number, number] | undefined {
  const road = f.model?.road;
  if (!road?.estimatedApproach || road.footway || !road.elevations || !road.junctionRadii) return;
  const left = road.junctionRadii[end - 1], right = road.junctionRadii[end];
  const rise = Math.abs(road.elevations[end] - road.elevations[end - 1]);
  const available = length - rise / .20;
  if (!rise || left + right <= 0 || available <= .001) return;
  const scale = Math.min(1, available / (left + right)) / length;
  return [left * scale, 1 - right * scale];
}

export function gradeFraction(t: number, incline?: readonly [number, number]) {
  return incline ? Math.max(0, Math.min(1, (t - incline[0]) / (incline[1] - incline[0]))) : t;
}

export const ASPHALT_OFFSET = 0.08;
// Mapped heights and style elevations can each reach ±1,000 m.
// The route sits another 0.14 m above the asphalt.
export const MIN_LINE_ELEVATION = -2000;
export const MAX_LINE_ELEVATION = 2000.05;
