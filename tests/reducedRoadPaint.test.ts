import { expect, it } from "vitest";
import { DEFAULT_STYLE, type GeoFeature } from "../src/geo/types";
import { MeshWriter, type V2 } from "../src/rendering/models/MeshWriter";
import { road } from "../src/rendering/models/road";

type Recipe = NonNullable<NonNullable<GeoFeature["model"]>["road"]>;
const path: V2[] = [[0, 0], [30, 0], [30, 35]];
function render(recipe: Partial<Recipe>, points: readonly V2[] = path) {
  const feature: GeoFeature = {
    id: "TPE", source: "test", layer: "roads", label: "TPE",
    geometry: { type: "LineString", coordinates: [[103.94, 1.37], [103.941, 1.37]] },
    style: { ...DEFAULT_STYLE, width: 9.6, elevation: .18, color: "#60676a" }, properties: {},
    model: { kind: "road", road: { lanes: 3, paved: true, sidewalk: false, footway: false, ...recipe } },
  };
  const writer = new MeshWriter();
  writer.id = feature.id; writer.key = 42;
  road(writer, points, feature, 0);
  return writer.finish();
}

it("paints the mapped lane count on the low-detail asphalt without lane meshes or painted caps", () => {
  const base = render({ lanes: 0 });
  for (const count of [2, 3, 4, 12]) {
    const marked = render({ lanes: count });
    expect(marked.indices).toEqual(base.indices);
    expect(marked.positions).toEqual(base.positions);
    expect(marked.keys).toEqual(base.keys);
    expect(marked.faceIds).toEqual(base.faceIds);
    const surface = marked.surface!;
    const along: number[] = [];
    for (let v = 0; v < surface.length; v += 3) {
      const [lateral, distance, material] = surface.slice(v, v + 3);
      if (material === 15) { expect(lateral).toBe(0); continue; }
      expect(material).toBe(16 + count);
      expect(Math.abs(lateral)).toBeCloseTo(4.8);
      along.push(distance);
    }
    expect(along).toEqual([0, 0, 30, 30, 65, 65]);
  }
  for (const recipe of [{ lanes: 0 }, { lanes: 1 }, { lanes: 2.5 }, { footway: true }, { paved: false }]) {
    const data = render(recipe);
    expect(data.surface!.filter((_, i) => i % 3 === 2).every(m => m < 18)).toBe(true);
  }
});

it("keeps unpainted junctions connected at bends and preserves grade and dash phase across them", () => {
  const points: V2[] = [[0, 0], [20, 0], [20, 0], [20, 5], [20, 25], [40, 25]];
  const marked = render({ junctionRadii: [0, 0, 0, 5, 0, 0], elevations: [0, 2, 2, 2.5, 4.5, 6.5] }, points);
  const surface = marked.surface!, painted = new Set<number>(), plain = new Set<number>();
  const seams = new Map<number, Set<string>>();
  for (let v = 0; v < surface.length; v += 3) {
    const [lateral, distance, material] = surface.slice(v, v + 3);
    if (lateral === 0) continue; // Plain rounded end caps.
    (material === 19 ? painted : plain).add(distance);
    expect(marked.positions[v + 1]).toBeCloseTo(.08 + distance / 10);
    if (distance !== 20 && distance !== 30) continue;
    let ends = seams.get(distance);
    if (!ends) seams.set(distance, ends = new Set());
    ends.add(Array.from(marked.positions.slice(v, v + 3)).join(","));
  }
  expect(painted).toEqual(new Set([0, 20, 30, 45, 65]));
  expect(plain).toEqual(new Set([20, 25, 30]));
  for (const ends of seams.values()) expect(ends.size).toBe(2);
  const unpainted = render({ junctionRadii: [70, 0, 0] });
  expect(unpainted.surface!.filter((_, i) => i % 3 === 2).every(m => m === 15)).toBe(true);
});
