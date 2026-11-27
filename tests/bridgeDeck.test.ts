/** Generated bridge geometry and its alignment with the route surface. */
import { describe, expect, it } from "vitest";
import { localFrame } from "../src/geo/math";
import { RoadSurfaceIndex } from "../src/geo/routeSurface";
import { DEFAULT_STYLE, type GeoFeature, type Position } from "../src/geo/types";
import { buildGeometry, type MeshData } from "../src/rendering/geometry";

const deck: Position[] = [[103.9054456, 1.4011911], [103.9056833, 1.4010919]];
const stairs: Position[] = [[103.9057195, 1.4011255], [103.9056762, 1.4010155],
  [103.9056575, 1.4010227], deck[1]];
const frame = localFrame(deck[0]);
function road(className: string, coordinates: Position[], elevations: number[], bridge: boolean,
  extra: Partial<NonNullable<NonNullable<GeoFeature["model"]>["road"]>> = {}): GeoFeature {
  const footway = className === "footway" || className === "steps";
  return { id: className, source: "test", layer: "roads", label: className,
    geometry: { type: "LineString", coordinates },
    style: { ...DEFAULT_STYLE, elevation: .18, width: footway ? 1.8 : 8, color: footway ? "#c2b9a6" : "#60676a" },
    model: { kind: "road", road: { footway, paved: true, sidewalk: false, lanes: footway ? 0 : 2, elevations, ...extra } },
    properties: { class: className, bridge } };
}
function mesh(f: GeoFeature, detail: 0 | 1) { return buildGeometry([f], deck[0], () => 1, detail); }
function ys(g: MeshData) { return g.positions.filter((_, i) => i % 3 === 1); }
function pavementFaces(g: MeshData) {
  const result: number[][] = [];
  for (let i = 0; i < g.indices.length; i += 3) {
    const vertices = g.indices.slice(i, i + 3);
    if (Math.abs(g.colors[vertices[0] * 3] - 0xc2 / 255) < .00001)
      result.push(Array.from(vertices, v => g.positions[v * 3 + 1]));
  }
  return result;
}

describe("mapped bridge decks", () => {
  it("keeps inferred fork landings flat and follows the tapered approach through both changes in grade", () => {
    const points = [frame.unproject(0, 0), frame.unproject(100, 0)];
    const feature = road("motorway", points, [.18, 5.18], false,
      { estimatedApproach: true, junctionRadii: [17, 13], nodeIds: [101, 102] });
    for (const detail of [0, 1] as const) {
      const g = mesh(feature, detail);
      const heightsAt = (x: number) => Array.from(ys(g)).filter((_, i) => Math.abs(g.positions[i * 3] - x) < .001);
      for (const [x, top, base] of [[0, .26, .26], [17, .26, .26], [87, 5.26, 4.76], [100, 5.26, 4.76]]) {
        const section = heightsAt(x);
        expect(section.some(value => Math.abs(value - top) < .0001)).toBe(true);
        expect(Math.min(...section)).toBeCloseTo(base, 5);
      }
    }
    const lookup = (reverse: boolean) => new RoadSurfaceIndex([feature], deck[0]).resolve({
      positions: reverse ? [...points].reverse() : points, nodePairs: [[101, 102]], durationSeconds: 10, distanceMetres: 100, source: "test" });
    for (const reverse of [false, true]) {
      const path = lookup(reverse), xs = path.positions.map(p => frame.project(p)[0]);
      expect(xs.some(x => Math.abs(x - 17) < .001)).toBe(true);
      expect(xs.some(x => Math.abs(x - 87) < .001)).toBe(true);
      for (let i = 0; i < xs.length; i++) {
        const expected = .40 + 5 * Math.max(0, Math.min(1, (xs[i] - 17) / 70));
        expect(path.elevations![i]).toBeCloseTo(expected, 4);
      }
      expect(path.segmentStates?.every(s => s === "surface")).toBe(true);
    }
  });

  it("shrinks opposing landings before they make a steeper approach and leaves measured roads intact", () => {
    const points = [frame.unproject(0, 0), frame.unproject(50, 0)];
    const recipe = { estimatedApproach: true, junctionRadii: [20, 20] };
    const f = road("motorway", points, [.18, 5.18], false, recipe);
    const g = mesh(f, 0);
    const corner = (x: number, y: number) => Array.from(ys(g)).some((v, i) =>
      Math.abs(v - y) < .0001 && Math.abs(g.positions[i * 3] - x) < .001);
    expect(corner(12.5, .26)).toBe(true);
    expect(corner(37.5, 5.26)).toBe(true);
    const measured = road("motorway", points, [.18, 5.18], false, { junctionRadii: [20, 20] });
    const simple = mesh(measured, 0);
    expect(Math.min(...ys(simple))).toBeCloseTo(.26, 5);
    // Paint clearances may split the mesh. Every inserted surface vertex must
    // still lie on the original measured incline, with flat caps at the ends.
    for (const [i, height] of ys(simple).entries()) {
      const distance = Math.max(0, Math.min(50, simple.positions[i * 3]));
      expect(height).toBeCloseTo(.26 + distance * .1, 4);
    }
  });
  it("draws the Punggol Road footbridge as a closed 0.28 m deck with no posts in the road below", () => {
    const f = road("footway", deck, [5.18, 5.18], true);
    const far = mesh(f, 0), close = mesh(f, 1);
    expect(far.indices.length / 3).toBe(68);
    for (const g of [far, close]) {
      expect(Math.min(...ys(g))).toBeCloseTo(4.98, 4);
      expect(g.faceIds.every(id => id === f.id)).toBe(true);
      expect(g.faceIds).toHaveLength(g.indices.length / 3);
    }
    expect(Math.max(...ys(far))).toBeCloseTo(5.26, 4);
    expect(Math.max(...ys(close))).toBeCloseTo(6.28, 4);
  });

  it("draws intermediate horizontal treads only for the mapped rising stairs at close detail", () => {
    const f = road("steps", stairs, [.18, 2.97, 3.44, 5.18], false);
    const near = pavementFaces(mesh(f, 1)), far = pavementFaces(mesh(f, 0));
    expect(near.length).toBeGreaterThan(far.length);
    expect(near.every(tri => Math.min(...tri) === Math.max(...tri))).toBe(true);
    expect(far.filter(tri => Math.max(...tri) > Math.min(...tri))).toHaveLength(6);
    expect(Math.min(...ys(mesh(f, 1)))).toBeCloseTo(-.02, 4);
    const flat = road("steps", deck, [.18, .18], false);
    expect(ys(mesh(flat, 1)).every(y => Math.abs(y - .26) < .0001)).toBe(true);
    const hidden = road("footway", deck, [5.18, 5.18], true, { surfaceHidden: true });
    expect(mesh(hidden, 1).indices).toHaveLength(0);
  });

  it("supports a sloped motor bridge and its mapped left sidewalk at both detail levels", () => {
    const points = [frame.unproject(0, 0), frame.unproject(50, 0), frame.unproject(500, 0)];
    const heights = [5.18, 7.18, 10.18];
    const f = road("motorway", points, heights, true, { sidewalk: true, sidewalkSide: "left" });
    for (const detail of [0, 1] as const) {
      const g = mesh(f, detail);
      for (const [i, height] of heights.entries()) {
        const x = frame.project(points[i])[0];
        const vertexIndices = [...g.keys.keys()].filter(j => Math.abs(g.positions[j * 3] - x) < .001);
        const below = vertexIndices.filter(j => Math.abs(g.positions[j * 3 + 1] - (height + .08 - .5)) < .001);
        const edges = below.map(j => g.positions[j * 3 + 2]);
        expect(Math.min(...edges)).toBeCloseTo(-4);
        expect(Math.max(...edges)).toBeCloseTo(5.2);
        expect(vertexIndices.some(j => Math.abs(g.positions[j * 3 + 1] - (height + .08)) < .001)).toBe(true);
      }
      expect(Math.max(...ys(g))).toBeCloseTo(10.3);
      expect(g.indices.length / 3).toBeLessThan(170);
    }
    const lower = road("residential", [frame.unproject(50, -30), frame.unproject(50, 30)], [.18, .18], false);
    const index = new RoadSurfaceIndex([f, lower], deck[0]);
    const routed = (positions: Position[]) => index.resolve({ positions, source: "test", durationSeconds: 30, distanceMetres: 500 });
    const upper = routed(points);
    expect(upper.elevations?.[0]).toBeCloseTo(5.40);
    expect(upper.elevations?.at(-1)).toBeCloseTo(10.40);
    expect(routed([frame.unproject(50, -25), frame.unproject(50, 25)]).elevations?.every(y => Math.abs(y - .4) < .001)).toBe(true);
  });

  it("closes the outside of a turn between separately mapped motor bridge ways at top and underside", () => {
    const junction = frame.unproject(0, 0);
    const a = road("service", [frame.unproject(-25, 0), junction], [5.18, 5.18], true);
    const b = road("service", [junction, frame.unproject(0, 25)], [5.18, 5.18], true);
    // Beyond the end of the incoming strip and outside the outgoing strip.
    // Both road ends must cover this wedge with their normal rounded footprint.
    function covers(g: MeshData, x: number, z: number, height: number) {
      for (let i = 0; i < g.indices.length; i += 3) {
        const tri = [...g.indices.slice(i, i + 3)].map(v => g.positions.slice(v * 3, v * 3 + 3));
        if (tri.some(p => Math.abs(p[1] - height) > .001)) continue;
        const signs = tri.map((p, j) => {
          const next = tri[(j + 1) % 3];
          return (next[0] - p[0]) * (z - p[2]) - (next[2] - p[2]) * (x - p[0]);
        });
        if (signs.every(s => s >= -.0001) || signs.every(s => s <= .0001)) return true;
      }
      return false;
    }
    for (const feature of [a, b]) {
      const g = mesh(feature, 0);
      expect(covers(g, 2, -2, 5.26)).toBe(true);
      expect(covers(g, 2, -2, 4.76)).toBe(true);
      expect(covers(g, 4, -4, 5.26)).toBe(false);
    }
  });

  it("keeps a long, steep two-point bridge bounded and ignores an untagged motor approach", () => {
    const end = frame.unproject(2500, 0), f = road("steps", [deck[0], end], [.18, 201.18], true);
    const g = mesh(f, 1);
    expect(g.indices.length / 3).toBeLessThan(1100);
    expect(pavementFaces(g).filter(tri => Math.max(...tri) > Math.min(...tri))).toHaveLength(2);
    expect(g.positions.every(Number.isFinite)).toBe(true);
    const approach = road("service", [deck[0], end], [.18, 5.18], false);
    expect(Math.min(...ys(mesh(approach, 0)))).toBeCloseTo(.26, 4);
  });
});

it("draws same-grade overlapping paths under the carriageway at both detail levels", () => {
  for (const detail of [0, 1] as const) {
    const path = road("footway", deck, [.18, .18], false);
    const car = road("secondary", deck, [.18, .18], false);
    const top = (f: GeoFeature) => {
      const geometry = mesh(f, detail);
      return Math.max(...geometry.positions.filter((_, i) => i % 3 === 1));
    };
    expect(top(path)).toBeCloseTo(.20, 5);
    expect(top(car)).toBeGreaterThanOrEqual(.259);
    expect(top(road("footway", deck, [.18, 5.18], false))).toBeCloseTo(5.26, 5);
  }
});