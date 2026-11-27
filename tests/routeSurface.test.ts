/** @file tests/routeSurface.test.ts @brief Test how the route follows road heights and where gaps appear at bridges, tunnels or uncertain crossings. @author Norman */
import { describe, expect, it } from "vitest";
import { RoadSurfaceIndex } from "../src/geo/routeSurface";
import { DEFAULT_STYLE, type GeoFeature, type Position, type RouteData } from "../src/geo/types";
import { localFrame } from "../src/geo/math";
import { buildGeometry } from "../src/rendering/geometry";
import { validateFeature } from "../src/geo/validation";
import { routeFeature } from "../src/geo/adapters";
import { RouteSampler } from "../src/engine/RoutePlayback";
const origin: Position = [103.85, 1.3], frame = localFrame(origin);
const p = (x: number, y = 0) => frame.unproject(x, y);
const route: RouteData = { positions: [p(0), p(100)], durationSeconds: 10, distanceMetres: 100, source: "test" };
const road = (id: string, points = [p(0), p(100)], heights = [0.18, 0.18], width = 6): GeoFeature => ({
  id, source: "roads", layer: "roads", label: id, geometry: { type: "LineString", coordinates: points },
  style: { ...DEFAULT_STYLE, width, elevation: 0.18 },
  model: { kind: "road", road: { elevations: heights, lanes: 0, footway: false, paved: true, sidewalk: false } }, properties: {},
});
describe("route surface reconciliation", () => {
  it("recovers annotated vertices lost to five-decimal rounding without changing the original endpoints or true turns", () => {
    // Woodlands Avenue 3. The rounded segment between points 2 and 3
    // introduces two opposing 11-degree turns on the almost straight way.
    const survey: Position[] = [[103.7730994, 1.4321679], [103.7729493, 1.4321509], [103.7729132, 1.4321461],
      [103.7728135, 1.4321328], [103.7727739, 1.4321275]];
    const encoded = survey.map(([x, y]): Position => [Math.round(x * 1e5) / 1e5, Math.round(y * 1e5) / 1e5]);
    const base = road("surveyed", survey, survey.map(() => 5.18));
    const feature = { ...base, model: { ...base.model!, road: { ...base.model!.road!, nodeIds: [1, 2, 3, 4, 5] } } };
    const index = new RoadSurfaceIndex([feature], encoded[0]);
    const input: RouteData = { ...route, positions: encoded, coordinatePrecision: 5, nodePairs: [[2, 1], [3, 2], [4, 3], [5, 4]] };
    const restored = index.resolve(input);
    for (const point of survey.slice(1, -1)) expect(restored.positions).toContainEqual(point);
    expect(restored.positions[0]).toEqual(encoded[0]); expect(restored.positions.at(-1)).toEqual(encoded.at(-1));
    expect(restored.segmentMask?.every(Boolean)).toBe(true);
    expect(restored.elevations?.every(h => Math.abs(h - 5.4) < .001)).toBe(true);
    for (const missing of [{ coordinatePrecision: undefined }, { coordinatePrecision: 6 as const }, { nodePairs: [[1, 5] as const] }]) {
      const retained = index.resolve({ ...input, ...missing });
      for (const original of encoded) expect(retained.positions).toContainEqual(original);
    }
  });

  it("keeps the encoded vertex when nearby annotated edges disagree or do not follow the route", () => {
    const left: Position = [103.8, 1.3], mid: Position = [103.80004, 1.30001], right: Position = [103.80009, 1.30002];
    const fixture = (id: string, geometry: Position[], nodeIds: number[]): GeoFeature => {
      const f = road(id, geometry, geometry.map(() => .18));
      return { ...f, model: { ...f.model!, road: { ...f.model!.road!, nodeIds } } };
    };
    const a = fixture("a", [left, [103.800041, 1.300011]], [1, 2]);
    const b = fixture("b", [[103.800043, 1.300012], right], [3, 4]);
    const input: RouteData = { ...route, positions: [left, mid, right], coordinatePrecision: 5, nodePairs: [[1, 2], [3, 4]] };
    expect(new RoadSurfaceIndex([a, b], left).resolve(input).positions).toContainEqual(mid);
    const offRoute = fixture("crossing", [[103.800041, 1.300011], [103.800041, 1.30009]], [1, 2]);
    expect(new RoadSurfaceIndex([offRoute], left).resolve(input).positions).toContainEqual(mid);
    const changed = fixture("updated", [left, [103.800047, 1.300011]], [1, 2]);
    expect(new RoadSurfaceIndex([changed], left).resolve(input).positions).toContainEqual(mid);
  });

  it.each([-1000, 1000])("supports derived ribbon heights at the road profile limit %s", value => {
    const base = road("raised", undefined, [value, value]);
    const shifted = { ...base, style: { ...base.style, elevation: value } };
    const result = new RoadSurfaceIndex([shifted], origin).resolve(route);
    expect(result.elevations![0]).toBeCloseTo(2 * value + 0.04, 6);
    const ribbon = routeFeature(result);
    expect(new RouteSampler(result.positions, result.elevations).sample(1).elevation).toBeCloseTo(ribbon.model!.line!.elevations![0], 6);
  });

  it("rejects non-boolean flags and detaches nested provider extras from validated roads", () => {
    const input = road("raw");
    for (const flag of ["footway", "paved", "sidewalk"]) {
      const malformed = { ...input, model: { ...input.model!, road: { ...input.model!.road!, [flag]: "false" } } };
      expect(() => validateFeature(malformed)).toThrow("booleans");
      expect(() => new RoadSurfaceIndex([malformed], origin)).toThrow("booleans");
    }
    const metadata = { description: "raw" };
    const normalized = validateFeature({ ...input, model: { ...input.model!, metadata,
      road: { ...input.model!.road!, metadata } } } as GeoFeature);
    metadata.description = "mutated";
    expect(normalized.model).not.toHaveProperty("metadata");
    expect(normalized.model!.road).not.toHaveProperty("metadata");
  });
  it("follows a mapped ramp and narrows the ribbon without changing the routed path", () => {
    const result = new RoadSurfaceIndex([road("bridge", undefined, [0.18, 5.18], 2)], origin).resolve(route);
    expect(result.positions.length).toBeGreaterThan(2);
    expect(result.positions[0]).toEqual(route.positions[0]);
    expect(result.positions.at(-1)).toEqual(route.positions[1]);
    expect(result.positions.every(point => Math.abs(frame.project(point)[1]) < 0.001)).toBe(true);
    expect(result.elevations?.[0]).toBeCloseTo(0.4);
    expect(result.elevations?.at(-1)).toBeCloseTo(5.4);
    expect(Math.max(...result.widths!)).toBeCloseTo(1.6);
    expect(result.surfaceMatch?.unknown).toBe(0);
  });
  it("rejects a perpendicular flyover instead of lifting the route onto it", () => {
    const result = new RoadSurfaceIndex([road("surface"), road("flyover", [p(50, -50), p(50, 50)], [5.18, 5.18])], origin).resolve(route);
    expect(result.elevations?.every(h => Math.abs(h - 0.4) < 0.001)).toBe(true);
    expect(result.surfaceMatch?.ambiguous).toBe(0);
  });
  it("does not guess between parallel stacked roads, but uses shared OSM nodes when available", () => {
    const lower = road("lower"), upper = road("upper", undefined, [5.18, 5.18]);
    const withNodes = { ...upper, model: { ...upper.model!, road: { ...upper.model!.road!, nodeIds: [101, 102] } } };
    const index = new RoadSurfaceIndex([lower, withNodes], origin);
    expect(index.resolve(route).surfaceMatch?.ambiguous).toBeGreaterThan(0);
    const matched = index.resolve({ ...route, nodeIds: [101, 102], nodePairs: [[101, 102]] });
    expect(matched.surfaceMatch?.ambiguous).toBe(0);
    expect(matched.elevations?.every(h => Math.abs(h - 5.4) < 0.001)).toBe(true);
    expect(index.resolve({ ...route, nodeIds: [101, 201, 102], nodePairs: [[101, 201], [201, 102]] }).surfaceMatch?.ambiguous).toBeGreaterThan(0);
    expect(index.resolve({ ...route, nodePairs: [[102, 101]] }).surfaceMatch?.ambiguous).toBe(0);
  });
  it("leaves a gap at the edge of bridge coverage rather than inventing a ramp to ground", () => {
    const result = new RoadSurfaceIndex([road("bridge", [p(0), p(40)], [5.18, 5.18])], origin).resolve(route);
    expect(result.surfaceMatch!.matched).toBeGreaterThan(0);
    expect(result.surfaceMatch!.unknown).toBeGreaterThan(0);
    const transition = result.elevations!.findIndex((height, i, values) => i > 0 && Math.abs(height - values[i - 1]) > 1) - 1;
    expect(transition).toBeGreaterThanOrEqual(0);
    expect(result.segmentMask![transition]).toBe(false);
    expect(result.segmentMask!.at(-1)).toBe(true); // Beyond the bridge, the route stays visible at its default height.
  });
  it("does not bridge an unsupported jump between two separately mapped road levels", () => {
    const result = new RoadSurfaceIndex([road("ground", [p(0), p(45)]), road("bridge", [p(55), p(100)], [5.18, 5.18])], origin).resolve(route);
    expect(result.segmentMask!.some(visible => !visible)).toBe(true);
    result.segmentMask!.forEach((visible, i) => {
      if (visible) expect(Math.abs(result.elevations![i + 1] - result.elevations![i])).toBeLessThan(1);
    });
  });
  it("hides ambiguous stacked edges rather than drawing a ground-level route through them", () => {
    const result = new RoadSurfaceIndex([road("lower"), road("upper", undefined, [5.18, 5.18])], origin).resolve(route);
    expect(result.surfaceMatch?.ambiguous).toBe(result.positions.length);
    expect(result.segmentMask?.every(visible => !visible)).toBe(true);
  });
  it("uses tunnel identities to hide the underground route and does not infer its altitude", () => {
    const base = road("tunnel");
    const tunnel = { ...base, model: { ...base.model!, road: { ...base.model!.road!, surfaceHidden: true, nodeIds: [101, 102] } } };
    const surfaceBase = road("surface");
    const surface = { ...surfaceBase, model: { ...surfaceBase.model!, road: { ...surfaceBase.model!.road!, nodeIds: [201, 202] } } };
    const index = new RoadSurfaceIndex([tunnel, surface], origin);
    const underground = index.resolve({ ...route, nodePairs: [[101, 102]] });
    expect(underground.surfaceMatch?.matched).toBe(underground.positions.length);
    expect(underground.elevations?.every(value => value > 0)).toBe(true); // The tunnel has no measured depth. Its reference height stays above zero.
    expect(underground.segmentMask?.every(visible => !visible)).toBe(true);
    expect(underground.segmentStates?.every(state => state === "hidden")).toBe(true);
    expect(underground.surfaceMatch?.hidden).toBe(underground.positions.length);
    const above = index.resolve({ ...route, nodePairs: [[201, 202]] });
    expect(above.segmentMask?.every(visible => visible)).toBe(true);
    const uncertain = index.resolve(route);
    expect(uncertain.surfaceMatch?.ambiguous).toBe(uncertain.positions.length);
    expect(uncertain.segmentMask?.every(visible => !visible)).toBe(true);
    expect(uncertain.segmentStates?.every(state => state === "ambiguous")).toBe(true);
    expect(buildGeometry([validateFeature(tunnel)], origin, () => 1, 1).indices).toHaveLength(0);
    expect(() => validateFeature({ ...tunnel, model: { ...tunnel.model, road: { ...tunnel.model.road, surfaceHidden: "yes" as unknown as boolean } } })).toThrow(/visibility/);
  });
  it("detects a short tunnel between samples without treating a surface road above it as underground", () => {
    const base = road("short-tunnel", [p(3), p(4)]);
    const tunnel = { ...base, model: { ...base.model!, road: { ...base.model!.road!, surfaceHidden: true, nodeIds: [101, 102] } } };
    const surfaceBase = road("surface");
    const surface = { ...surfaceBase, model: { ...surfaceBase.model!, road: { ...surfaceBase.model!.road!, nodeIds: [201, 202] } } };
    const index = new RoadSurfaceIndex([tunnel, surface], origin);
    const uncertain = index.resolve(route);
    expect(uncertain.segmentStates![0]).toBe("ambiguous");
    expect(uncertain.segmentMask![0]).toBe(false);
    const below = index.resolve({ ...route, nodePairs: [[101, 102]] });
    expect(below.segmentStates![0]).toBe("hidden");
    expect(below.segmentMask![0]).toBe(false);
    const above = index.resolve({ ...route, nodePairs: [[201, 202]] });
    expect(above.segmentStates!.every(state => state === "surface")).toBe(true);
    expect(above.segmentMask!.every(Boolean)).toBe(true);
    expect(below.positions[0]).toEqual(route.positions[0]);
    expect(below.positions.at(-1)).toEqual(route.positions.at(-1));
    expect(below.durationSeconds).toBe(route.durationSeconds);
  });
  it("detects a short separate deck between samples instead of drawing straight through it", () => {
    const index = new RoadSurfaceIndex([road("surface"), road("short-deck", [p(3), p(4)], [5.18, 5.18])], origin);
    const result = index.resolve(route);
    expect(result.segmentStates![0]).toBe("ambiguous");
    expect(result.segmentMask![0]).toBe(false);
  });
  it("supports explicit signed road heights without inferring underground visibility from altitude", () => {
    const belowDatum = validateFeature(road("surveyed-below-datum", undefined, [-6, -4]));
    const result = new RoadSurfaceIndex([belowDatum], origin).resolve(route);
    expect(result.elevations![0]).toBeCloseTo(-5.78);
    expect(result.elevations!.at(-1)).toBeCloseTo(-3.78);
    expect(result.segmentStates!.every(state => state === "surface")).toBe(true);
    const data = buildGeometry([belowDatum], origin, () => 1, 1);
    const heights = Array.from(data.positions).filter((_, i) => i % 3 === 1);
    expect(Math.min(...heights)).toBeCloseTo(-5.92);
    expect(Math.max(...heights)).toBeLessThan(-3.8);
    const shifted = validateFeature({ ...belowDatum, style: { ...belowDatum.style, elevation: -2 } });
    expect(new RoadSurfaceIndex([shifted], origin).resolve(route).elevations![0]).toBeCloseTo(-7.96);
    expect(() => validateFeature(road("invalid", undefined, [-1001, -4]))).toThrow(/finite/);
  });
  it("leaves missing coverage unresolved and never attaches a route to a footpath", () => {
    const path = road("path");
    const result = new RoadSurfaceIndex([{ ...path, model: { ...path.model!, road: { ...path.model!.road!, footway: true } } }], origin).resolve(route);
    expect(result.surfaceMatch?.matched).toBe(0);
    expect(result.surfaceMatch?.unknown).toBe(result.positions.length);
  });
  it("bounds resampling while preserving all input turns", () => {
    const turns = Array.from({ length: 10000 }, (_, i) => p(i, i % 2));
    const result = new RoadSurfaceIndex([], origin).resolve({ ...route, positions: turns });
    expect(result.positions).toEqual(turns);
    expect(result.positions).toHaveLength(10000);
    expect(() => new RoadSurfaceIndex([], origin).resolve({ ...route, positions: [...turns, p(10001)] })).toThrow(/at most 10,000/);
  });
  it("samples short straight edges within ten metres and stays bounded on long sparse routes", () => {
    const index = new RoadSurfaceIndex([], origin);
    const short = index.resolve({ ...route, positions: [p(0), p(19)] });
    expect(short.positions.length).toBe(3);
    const turns = Array.from({ length: 1000 }, (_, i) => p(i * 150, i % 2));
    const long = index.resolve({ ...route, positions: turns });
    expect(long.positions.length).toBeLessThanOrEqual(10000);
    const keys = new Set(long.positions.map(position => position.join(",")));
    expect(turns.every(position => keys.has(position.join(",")))).toBe(true);
  });
  it("does not claim a match after scanning only part of an overloaded road cell", () => {
    const roads = Array.from({ length: 513 }, (_, i) => road(`road-${i}`));
    const result = new RoadSurfaceIndex(roads, origin).resolve(route);
    expect(result.surfaceMatch).toMatchObject({ matched: 0, truncated: true });
    expect(result.surfaceMatch!.unknown).toBe(result.positions.length);
    expect(result.segmentMask!.every(visible => !visible)).toBe(true);
  });
  it("continues matching Kranji Expressway beside a long diagonal service road", () => {
    const center: Position = [103.71793915, 1.36913857];
    const positions: Position[] = [[103.7173903, 1.3688821], [103.71792, 1.3691302], [103.7182963, 1.3692978]];
    const nearby = road("osm.way.1097607472.road.0", [[103.7118667, 1.3656269], [103.7192202, 1.3588782]]);
    const result = new RoadSurfaceIndex([nearby, road("KJE", positions, [0.18, 0.18, 0.18], 12.8)], center)
      .resolve({ ...route, positions });
    expect(result.surfaceMatch).toMatchObject({ matched: result.positions.length, truncated: false });
    expect(result.segmentStates?.every(state => state === "surface")).toBe(true);
  });
  it.each([1, -1])("still detects a hidden diagonal within the padded grid corridor (%i)", sign => {
    const coordinates = [p(-500 * sign, -500), p(500 * sign, 500)];
    const tunnel = road("diagonal", coordinates, [0.18, 0.18], 15);
    const hidden = { ...tunnel, model: { ...tunnel.model!, road: { ...tunnel.model!.road!, surfaceHidden: true } } };
    // The shifted route crosses grid corners on the opposite side of the cell edge.
    const positions = [p(0, 5), p(100 * sign, 105)];
    const result = new RoadSurfaceIndex([hidden], origin).resolve({ ...route, positions });
    expect(result.surfaceMatch).toMatchObject({ hidden: result.positions.length, truncated: false });
    expect(result.segmentStates?.every(state => state === "hidden")).toBe(true);
    expect(result.segmentMask?.every(flag => !flag)).toBe(true);
  });
  it("does not claim a surface match when a competing tunnel exceeds the index coverage budget", () => {
    const tunnel = road("tunnel", [p(-8000, -8000), p(8000, 8000)]);
    const hidden = { ...tunnel, model: { ...tunnel.model!, road: { ...tunnel.model!.road!, surfaceHidden: true } } };
    const positions = [p(0), p(100, 100)];
    const result = new RoadSurfaceIndex([road("surface", positions), hidden], origin).resolve({ ...route, positions });
    expect(result.surfaceMatch).toEqual({ matched: 0, unknown: 2, ambiguous: 0, truncated: true });
    expect(result.segmentMask).toEqual([false]);
    expect(result.elevations).toBeUndefined();
  });
  it("never uses a partial list of route node pairs as proof of a road match", () => {
    const nodePairs = Array.from({ length: 200001 }, () => [101, 102] as const);
    const result = new RoadSurfaceIndex([road("surface")], origin).resolve({ ...route, nodePairs });
    expect(result.surfaceMatch).toMatchObject({ matched: 0, truncated: true });
    expect(result.segmentMask).toEqual([false]);
  });
  it("bounds total matching work and labels the unexamined route samples", () => {
    const roads = Array.from({ length: 500 }, (_, i) => road(`road-${i}`));
    const positions = Array.from({ length: 10000 }, (_, i) => p((i % 2) * 100));
    const result = new RoadSurfaceIndex(roads, origin).resolve({ ...route, positions });
    expect(result.surfaceMatch).toMatchObject({ matched: 500, unknown: 9500, truncated: true });
    expect(result.segmentMask![499]).toBe(false);
    expect(result.segmentMask!.slice(499).every(visible => !visible)).toBe(true);
  });
  it("builds elevated variable-width ribbons and rejects malformed profiles", () => {
    const feature: GeoFeature = { ...road("route"), layer: "route", model: { kind: "line", line: { elevations: [1, 5], widths: [1, 2] } } };
    const data = buildGeometry([validateFeature(feature)], origin, () => 1, 1);
    const heights = Array.from(data.positions).filter((_, i) => i % 3 === 1);
    expect(Math.min(...heights)).toBe(1); expect(Math.max(...heights)).toBe(5);
    expect(() => validateFeature({ ...feature, model: { kind: "line", line: { elevations: [1] } } })).toThrow(/profile/);
    expect(() => validateFeature({ ...feature, model: { kind: "line", line: { widths: [1, NaN] } } })).toThrow(/finite/);
  });
  it("keeps masked edges empty without rounded caps protruding into internal gaps", () => {
    const feature = validateFeature({ ...road("route", [p(0), p(10), p(20), p(30)], [0.18, 0.18, 0.18, 0.18]),
      layer: "route", model: { kind: "line", line: { elevations: [1, 1, 5, 5], segmentMask: [true, false, true] } } });
    const data = buildGeometry([feature], origin, () => 1, 1);
    const xs = Array.from(data.positions).filter((_, i) => i % 3 === 0);
    expect(xs.every(x => x <= 10.001 || x >= 19.999)).toBe(true);
    expect(data.indices.length).toBeGreaterThan(0);
    expect(Object.isFrozen(feature.model!.line!.segmentMask)).toBe(true);
    expect(() => validateFeature({ ...feature, model: { kind: "line", line: { segmentMask: [true] } } })).toThrow(/mask/);
    expect(() => validateFeature({ ...feature, model: { kind: "line", line: { segmentMask: [true, 1, true] as unknown as boolean[] } } })).toThrow(/mask/);
    const hidden = validateFeature({ ...feature, model: { kind: "line", line: { segmentMask: [false, false, false] } } });
    expect(buildGeometry([hidden], origin, () => 1, 1).indices).toHaveLength(0);
  });
});

describe("drawn carriageway geometry", () => {
  it("rounds the ends of a sloping way outside its surveyed cross sections", () => {
    const f = road("ramp", [p(0, 0), p(30, 40)], [2, 8], 10);
    const mesh = buildGeometry([f], origin, () => 1, 0);
    // The outward halves use seven triangles per cap plus two for the road.
    expect(mesh.indices.length / 3).toBe(16);
    const start: number[] = [], end: number[] = [];
    for (let i = 12; i < mesh.positions.length; i += 3) {
      const [x, y, z] = mesh.positions.slice(i, i + 3);
      const along = 0.6 * x + 0.8 * z;
      (y < 5 ? start : end).push(along);
    }
    expect(Math.max(...start)).toBeCloseTo(0, 4);
    expect(Math.min(...start)).toBeCloseTo(-5, 4);
    expect(Math.min(...end)).toBeCloseTo(50, 4);
    expect(Math.max(...end)).toBeCloseTo(55, 4);
  });

  it("joins both sides of a closed road at its first mapped node without capping it twice", () => {
    const f = road("loop", [p(0, 0), p(30, 0), p(30, 30), p(0, 30), p(0, 0)], [1, 2, 3, 2, 1]);
    const mesh = buildGeometry([f], origin, () => 1, 0);
    expect(mesh.indices.length / 3).toBe(8);
    expect(mesh.positions.slice(0, 6)).toEqual(mesh.positions.slice(-6));
    expect(mesh.positions[0]).toBeCloseTo(-3);
    expect(mesh.positions[2]).toBeCloseTo(-3);
  });

  it("keeps painted lanes on the source road colour and carries dash distance across bends", () => {
    const f = road("turn", [p(0), p(20), p(20, 15)], [1, 2, 3], 8);
    const marked = { ...f, style: { ...f.style, color: "#405060" },
      model: { ...f.model!, road: { ...f.model!.road!, lanes: 2 } } };
    const mesh = buildGeometry([marked], origin, () => 1, 1);
    const distance: number[] = [];
    for (let i = 0; i < mesh.surface!.length; i += 3) {
      if (mesh.surface![i + 2] !== 5) continue;
      distance.push(mesh.surface![i + 1]);
      expect(Math.abs(mesh.surface![i])).toBeCloseTo(0.2);
      expect(mesh.colors[i]).toBeCloseTo(64 / 255);
      expect(mesh.colors[i + 1]).toBeCloseTo(80 / 255);
      expect(mesh.colors[i + 2]).toBeCloseTo(96 / 255);
    }
    expect(distance).toEqual([0, 0, 20, 20, 35, 35]);
  });
});

describe("surface detail at mapped intersections", () => {
  it("renders a coplanar Punggol footway below the carriageway, including its caps, preserving source height", () => {
    // OSM node 4699839290 is shared by way/476389384 and way/879148198.
    const node: Position = [103.9023891, 1.4052629], around = localFrame(node);
    const cross = road("punggol-central", [around.unproject(-10, 0), node, around.unproject(10, 0)], [.18,.18,.18], 9.6);
    const base = road("footway", [around.unproject(0, -8), node, around.unproject(0, 8)], [.18,.18,.18], 1.8);
    const footway = { ...base, model: { ...base.model!, road: { ...base.model!.road!, footway: true } } };
    for (const detail of [0, 1] as const) {
      const foot = buildGeometry([footway], node, () => 1, detail);
      const street = buildGeometry([cross], node, () => 1, detail);
      expect(foot.surface!.filter((_, i) => i % 3 === 2).every(m => m === 0)).toBe(true);
      const surface = detail ? 14 : 15;
      for (let i = 0; i < street.positions.length; i += 3) {
        if (street.surface![i + 2] === 11) continue; // Edge paint.
        expect(street.surface![i + 2]).toBe(surface);
        expect(street.positions[i + 1]).toBeCloseTo(.26);
      }
      expect(footway.model.road.elevations).toEqual([.18, .18, .18]);
      expect(foot.positions.filter((_, i) => i % 3 === 1).every(y => Math.abs(y - .20) < .00001)).toBe(true);
    }
  });

  it("clips overlapping junction clearances across short segments and preserves dash phase, grade and asphalt", () => {
    const f = road("three-approaches", [p(0), p(13), p(16), p(20), p(30), p(50)], [1, 2.3, 2.6, 3, 4, 6], 8);
    const withRadii = (radii: number[]) => validateFeature({ ...f, model: { kind: "road", road: {
      ...f.model!.road!, lanes: 2, sidewalk: true, junctionRadii: radii,
    } } });
    const feature = withRadii([0, 0, 7, 5, 0, 0]);
    expect(Object.isFrozen(feature.model!.road!.junctionRadii)).toBe(true);
    const mesh = buildGeometry([feature], origin, () => 1, 1);
    const dashDistances = new Set<number>();
    const asphaltXs = new Set<number>();
    for (let i = 0; i < mesh.indices.length; i += 3) {
      const triangle = Array.from(mesh.indices.slice(i, i + 3), n => n * 3);
      const material = mesh.surface![triangle[0] + 2];
      const xs = triangle.map(j => mesh.positions[j]);
      if (material === 14) {
        xs.forEach(x => asphaltXs.add(Math.round(x)));
      } else {
        expect(Math.max(...xs) <= 9.001 || Math.min(...xs) >= 24.999).toBe(true);
        if (material === 5) for (const j of triangle) {
          const x = mesh.positions[j];
          dashDistances.add(Math.round(mesh.surface![j + 1]));
          expect(mesh.positions[j + 1]).toBeCloseTo(1.1 + .1 * x);
        }
      }
    }
    expect(dashDistances).toEqual(new Set([0, 9, 25, 30, 50]));
    expect(asphaltXs.has(16)).toBe(true);
    expect(asphaltXs.has(20)).toBe(true);
    const shortApproach = buildGeometry([withRadii([100, 0, 0, 0, 0, 0])], origin, () => 1, 1);
    expect(shortApproach.surface!.filter((_, i) => i % 3 === 2).every(m => m === 14)).toBe(true);
    for (const bad of [[0], [0, 0, 0, 0, 0, NaN], [0, 0, 0, 0, 101, 0]]) {
      expect(() => withRadii(bad)).toThrow();
    }
  });
});

describe("route preview inside a solid building", () => {
  const rect = (left: number, right: number, south: number, north: number) =>
    [p(left, south), p(right, south), p(right, north), p(left, north), p(left, south)];
  const building = (rings: Position[][], bottom = 0, top = 9): GeoFeature => ({
    id: "solid", source: "blocks", label: "Block", layer: "buildings",
    geometry: { type: "Polygon", coordinates: rings }, model: { kind: "building" },
    properties: {}, style: { ...DEFAULT_STYLE, elevation: bottom, height: top - bottom },
  });
  const wall = building([rect(22, 24, -3, 3)]);
  it("recognises an interior crossing between samples without displacing the path or altering timing", () => {
    const reference = new RoadSurfaceIndex([road("main")], origin).resolve(route);
    const result = new RoadSurfaceIndex([wall, road("main")], origin).resolve(route);
    expect(result.positions).toEqual(reference.positions);
    expect(result.elevations).toEqual(reference.elevations);
    expect(result.distanceMetres).toBe(route.distanceMetres);
    expect(result.durationSeconds).toBe(route.durationSeconds);
    expect(result.segmentStates!.filter(s => s === "ambiguous")).toHaveLength(1);
    const i = result.segmentStates!.indexOf("ambiguous");
    expect(frame.project(result.positions[i])[0]).toBeLessThan(22);
    expect(frame.project(result.positions[i + 1])[0]).toBeGreaterThan(24);
    expect(result.segmentMask![i]).toBe(false);
    expect(result.segmentMask!.filter(x => !x)).toHaveLength(1);
  });

  it("preserves openings, roof clearance, open families, boundary grazes and unaudited ground heights", () => {
    const safe = [
      building([rect(-10, 110, -10, 10), rect(-2, 102, -2, 2)]),
      building([rect(22, 24, -3, 3)], 4, 10),
      building([rect(10, 80, -.07, 3)]),
      building([rect(10, 80, 0, 3)]),
      { ...wall, model: { kind: "building", family: "canopy" } } as GeoFeature,
      { ...wall, model: { kind: "building", family: "parking" } } as GeoFeature,
      { ...wall, properties: { datasetId: "audited-city-pack", clearanceReviewCount: 0 } },
    ];
    for (const open of safe)
      expect(new RoadSurfaceIndex([road("main"), open], origin).resolve(route).segmentStates!.every(s => s === "surface")).toBe(true);
    const bridge = road("bridge", [p(0), p(100)], [12, 12]);
    expect(new RoadSurfaceIndex([bridge, wall], origin).resolve(route).segmentStates!.every(s => s === "surface")).toBe(true);
    expect(new RoadSurfaceIndex([wall], origin).resolve(route).segmentStates!.every(s => s === "unknown")).toBe(true);
    const tunnel = road("tunnel");
    const hidden = { ...tunnel, model: { ...tunnel.model!, road: { ...tunnel.model!.road!, surfaceHidden: true } } };
    expect(new RoadSurfaceIndex([hidden, wall], origin).resolve(route).segmentStates!.every(s => s === "hidden")).toBe(true);
  });

  it("intersects the height of a slope at the same point as the footprint", () => {
    const ramp = road("ramp", [p(0), p(8)], [.18, 8.18]);
    const short = { ...route, positions: [p(0), p(8)] };
    const resolve = (x0: number, x1: number) =>
      new RoadSurfaceIndex([ramp, building([rect(x0, x1, -3, 3)], 2.6, 3.6)], origin).resolve(short);
    expect(resolve(0, 4).segmentStates).toEqual(["ambiguous"]);
    expect(resolve(5, 8).segmentStates).toEqual(["surface"]);
  });
});
