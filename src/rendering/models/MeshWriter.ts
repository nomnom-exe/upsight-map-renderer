/**
 * @file src/rendering/models/MeshWriter.ts
 * @brief Build model meshes from vertices and triangles.
 * @author Norman
 * @description Stores surface coordinates and a feature ID for each triangle so the renderer can identify what was picked.
 */

import earcut from "earcut";
import type { MeshData } from "../geometry.js";
export type V2 = readonly [number, number];
export type V3 = readonly [number, number, number];
export type RGB = readonly [number, number, number];
export const rgb = (hex: string): RGB =>
  [1, 3, 5].map(
    (i) => parseInt(hex.slice(i, i + 2), 16) / 255,
  ) as unknown as RGB;
// A semicircle with eight intervals has a maximum chord error of 1.9% of its radius.
const capArc = Array.from({ length: 9 }, (_, i) => {
  const a = i * Math.PI / 8;
  return [Math.sin(a), Math.cos(a)] as const;
});
/** Half-width offset at a ribbon vertex, shared by road paint and solid decks. */
export function ribbonJoin(previous: V2 | undefined, center: V2, next: V2 | undefined): [number, number, number] {
  const a = previous ?? center, b = previous ? center : next ?? center;
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const previousLength = Math.hypot(dx, dz) || 1;
  const beforeX = -dz / previousLength, beforeZ = dx / previousLength;
  const nextDx = next ? next[0] - center[0] : dx, nextDz = next ? next[1] - center[1] : dz;
  const nextLength = next ? Math.hypot(nextDx, nextDz) || 1 : previousLength;
  const afterX = -nextDz / nextLength, afterZ = nextDx / nextLength;
  const length = Math.hypot(beforeX + afterX, beforeZ + afterZ);
  const nx = length < .01 ? afterX : (beforeX + afterX) / length;
  const nz = length < .01 ? afterZ : (beforeZ + afterZ) / length;
  return [nx, nz, Math.min(2.5, 1 / Math.max(.1, nx * afterX + nz * afterZ))];
}

/** Short circular outside edge. Straight and gentle turns keep the original pair of vertices. */
function exteriorArc(before: V2, center: V2, after: V2, radius: number) {
  const ax = center[0] - before[0], az = center[1] - before[1];
  const bx = after[0] - center[0], bz = after[1] - center[1];
  const turn = Math.atan2(ax * bz - az * bx, ax * bx + az * bz);
  const side = turn > 0 ? -1 : 1;
  const start = Math.atan2(az, ax) + side * Math.PI / 2;
  const count = Math.ceil(Math.abs(turn) / (Math.PI / 8));
  const offsets: V2[] = [];
  for (let i = 0; i <= count; i++) {
    const angle = start + turn * i / count;
    offsets.push([radius * Math.cos(angle), radius * Math.sin(angle)]);
  }
  return { side, offsets };
}

/** Each triangle belongs to an editable feature. Surface coordinates (UVs) use metres by default. */
export class MeshWriter {
  private p: number[] = [];
  private c: number[] = [];
  private k: number[] = [];
  private s: number[] = [];
  private ix: number[] = [];
  private ids: string[] = [];
  private triangulations = new WeakMap<readonly (readonly V2[])[], {
    flat: number[];
    ringLengths: number[];
    indices: number[];
  }>();
  id = "";
  key = 0;
  pointTransform?: { x: number; z: number; angle: number };
  vertex(p: V3, color: RGB, uv: V2 = [0, 0], material = 0, shade = 1) {
    const i = this.p.length / 3;
    const t = this.pointTransform;
    if (t) {
      const x = p[0] - t.x,
        z = p[2] - t.z,
        c = Math.cos(t.angle),
        s = Math.sin(t.angle);
      this.p.push(t.x + x * c - z * s, p[1], t.z + x * s + z * c);
    } else this.p.push(p[0], p[1], p[2]);
    this.c.push(color[0] * shade, color[1] * shade, color[2] * shade);
    this.k.push(this.key);
    this.s.push(uv[0], uv[1], material);
    return i;
  }
  tri(a: number, b: number, c: number) {
    this.ix.push(a, b, c);
    this.ids.push(this.id);
  }
  quad(
    a: V3,
    b: V3,
    c: V3,
    d: V3,
    color: RGB,
    material = 0,
    u = 1,
    v = 1,
    shade = 1,
    vOffset = 0,
  ) {
    const aa = this.vertex(a, color, [0, vOffset], material, shade),
      bb = this.vertex(b, color, [u, vOffset], material, shade),
      cc = this.vertex(c, color, [u, vOffset + v], material, shade),
      dd = this.vertex(d, color, [0, vOffset + v], material, shade);
    this.tri(aa, bb, cc);
    this.tri(aa, cc, dd);
  }
  polygon(
    rings: readonly (readonly V2[])[],
    y: number,
    color: RGB,
    material = 0,
  ) {
    const saved = this.triangulations.get(rings);
    const cached = saved && saved.ringLengths.length === rings.length &&
      rings.every((ring, i) => ring.length === saved.ringLengths[i]) ? saved : undefined;
    let flat: number[] | undefined = cached ? undefined : [];
    let coordinate = 0;
    const vs: number[] = [];
    for (const ring of rings) {
      for (const [x, z] of ring) {
        // Parking decks at different heights can reuse the same triangle indices.
        // Check each coordinate in case the caller changed the footprint.
        // Each deck still gets its own height, material and feature ID.
        if (!flat && (cached!.flat[coordinate] !== x || cached!.flat[coordinate + 1] !== z))
          flat = cached!.flat.slice(0, coordinate);
        flat?.push(x, z);
        coordinate += 2;
        vs.push(this.vertex([x, y, z], color, [x, z], material));
      }
    }
    let indices = cached?.indices;
    if (flat) {
      const holes: number[] = [];
      let vertices = 0;
      for (const [i, ring] of rings.entries()) {
        if (i) holes.push(vertices);
        vertices += ring.length;
      }
      indices = earcut(flat, holes);
      this.triangulations.set(rings, { flat, ringLengths: rings.map((ring) => ring.length), indices });
    }
    if (!indices) return;
    for (let i = 0; i < indices.length; i += 3)
      this.tri(vs[indices[i]], vs[indices[i + 1]], vs[indices[i + 2]]);
  }
  walls(
    rings: readonly (readonly V2[])[],
    base: number,
    top: number,
    color: RGB,
    material = 0,
    facade?: { floorHeight: number; datum: number },
  ) {
    // Scale the vertical surface coordinates so each storey spans 3.2 UV units.
    const verticalScale = facade ? 3.2 / facade.floorHeight : 1;
    for (const ring of rings)
      for (let i = 0; i < ring.length; i++) {
        const [ax, az] = ring[i],
          [bx, bz] = ring[(i + 1) % ring.length],
          length = Math.hypot(bx - ax, bz - az);
        if (length < 0.01) continue;
        const shade =
          0.67 +
          0.3 * (0.5 + (0.5 * ((bz - az) * 0.7 - (bx - ax) * 0.7)) / length);
        this.quad(
          [ax, base, az],
          [bx, base, bz],
          [bx, top, bz],
          [ax, top, az],
          color,
          material,
          length,
          (top - base) * verticalScale,
          shade,
          facade ? (base - facade.datum) * verticalScale : 0,
        );
      }
  }
  box(
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    color: RGB,
    material = 0,
  ) {
    const ring: V2[] = [
      [x - w / 2, z - d / 2],
      [x + w / 2, z - d / 2],
      [x + w / 2, z + d / 2],
      [x - w / 2, z + d / 2],
    ];
    this.walls([ring], y, y + h, color, material);
    this.polygon([ring], y + h, color);
  }
  ribbon(
    points: readonly V2[],
    width: number | readonly number[],
    y: number | readonly number[],
    color: RGB,
    material = 0,
    round = true,
    offset = 0,
    segmentMask?: readonly boolean[],
    distanceOffset = 0,
    roundJoins = false,
    neighbours?: { before?: V2; after?: V2 },
  ) {
    if (segmentMask) {
      // Apply the mask before removing duplicate points so it matches the original edges.
      // Use flat ends at gaps to keep them open.
      for (let edge = 0; edge < segmentMask.length;) {
        if (!segmentMask[edge]) { edge++; continue; }
        const start = edge;
        while (edge < segmentMask.length && segmentMask[edge]) edge++;
        this.ribbon(points.slice(start, edge + 1), typeof width === "number" ? width : width.slice(start, edge + 1),
          typeof y === "number" ? y : y.slice(start, edge + 1), color, material, false, offset, undefined, 0, roundJoins);
      }
      if (round) for (const index of [0, points.length - 1]) {
        if (!segmentMask[index === 0 ? 0 : index - 1]) continue;
        this.disc(points[index][0], typeof y === "number" ? y : y[index], points[index][1], (typeof width === "number" ? width : width[index]) / 2, color);
      }
      return;
    }
    // Use two vertices per point and share them between neighbouring segments.
    // That keeps each join connected without extra triangles for a round cap.
    const p = points
      .map((v, i) => ({ v, h: typeof y === "number" ? y : y[i], width: typeof width === "number" ? width : width[i] }))
      .filter(
        (p, i) =>
          !i ||
          Math.hypot(p.v[0] - points[i - 1][0], p.v[1] - points[i - 1][1]) >
            0.001,
      );
    if (p.length < 2) return;
    const first = p[0], last = p[p.length - 1];
    const closed = p.length > 3 && first.h === last.h && first.width === last.width &&
      Math.hypot(first.v[0] - last.v[0], first.v[1] - last.v[1]) <= 0.001;
    let distance = distanceOffset;
    let previousPair: number[] | undefined;
    for (let i = 0; i < p.length; i++) {
      const {
        v: [x, z],
        h,
        width,
      } = p[i];
      const before = i > 0 ? p[i - 1].v : closed ? p[p.length - 2].v : neighbours?.before;
      const after = i < p.length - 1 ? p[i + 1].v : closed ? p[1].v : neighbours?.after;
      const [nx, nz, scale] = ribbonJoin(before, p[i].v, after);
      if (i) distance += Math.hypot(x - p[i - 1].v[0], z - p[i - 1].v[1]);
      const half = width / 2;
      const vertex = (dx: number, dz: number, side: number) =>
        this.vertex([x + dx, h, z + dz], color, [side * half, distance], material);
      const mitre = (side: number) => vertex(nx * (offset + side * half) * scale, nz * (offset + side * half) * scale, side);
      // At sharp route turns the outer mitre can extend well beyond the stroke width.
      // Round that edge only. The two road-facing faces still meet at the original grade.
      const arc = roundJoins && !offset && before && after && scale > 1.035
        ? exteriorArc(before, p[i].v, after, half) : undefined;
      let incoming: number[], outgoing: number[];
      if (arc) {
        const inner = mitre(-arc.side);
        const edge = arc.offsets.map(([dx, dz]) => vertex(dx, dz, arc.side));
        const pair = (outside: number) => arc.side < 0 ? [outside, inner] : [inner, outside];
        incoming = pair(edge[0]);
        outgoing = pair(edge[edge.length - 1]);
        // The last cross-section of a closed route repeats its first corner.
        if (!closed || i < p.length - 1) for (let j = 1; j < edge.length; j++) {
          if (arc.side < 0) this.tri(inner, edge[j], edge[j - 1]);
          else this.tri(inner, edge[j - 1], edge[j]);
        }
      } else {
        incoming = outgoing = [mitre(-1), mitre(1)];
      }
      if (previousPair) {
        this.tri(previousPair[0], previousPair[1], incoming[1]);
        this.tri(previousPair[0], incoming[1], incoming[0]);
      }
      previousPair = outgoing;
    }
    if (round && !closed) {
      // A real road end extends half a road width beyond the final mapped node.
      // Give the cap plain asphalt so dash paint ends at that node.
      const capMaterial = material >= 18 && material <= 28 ? 15 : material === 14 || material === 15 ? material : 0;
      if (!neighbours?.before) this.ribbonCap(first.v, p[1].v, first.h, first.width / 2, color, -offset, capMaterial);
      if (!neighbours?.after) this.ribbonCap(last.v, p[p.length - 2].v, last.h, last.width / 2, color, offset, capMaterial);
    }
  }
  ribbonCap(end: V2, adjacent: V2, height: number, radius: number, color: RGB, offset: number, material: number,
    shell?: { thickness: number; underside: RGB; edge: RGB }) {
    // Extend only beyond the last cross-section. A full disc overlaps the strip,
    // especially visibly at the end of a sloping road.
    const dx = end[0] - adjacent[0], dz = end[1] - adjacent[1];
    const length = Math.hypot(dx, dz);
    if (length <= 0.001) return;
    const x = dx / length, z = dz / length;
    const cx = end[0] - z * offset, cz = end[1] + x * offset;
    let first = 0, previous = 0, firstBottom = 0, previousBottom = 0;
    let previousPoint: V3 | undefined;
    for (let i = 0; i < capArc.length; i++) {
      const [forward, side] = capArc[i];
      const point: V3 = [cx + radius * (forward * x - side * z), height, cz + radius * (forward * z + side * x)];
      const current = this.vertex(point, color, [0, 0], material);
      if (shell) {
        const y = height - shell.thickness, bottom: V3 = [point[0], y, point[2]];
        const below = this.vertex(bottom, shell.underside);
        if (!i) firstBottom = below;
        else if (i > 1) this.tri(firstBottom, below, previousBottom);
        if (previousPoint) this.quad(previousPoint, [previousPoint[0], y, previousPoint[2]], bottom, point, shell.edge);
        previousPoint = point;
        previousBottom = below;
      }
      if (i === 0) first = current;
      else if (i > 1) this.tri(first, previous, current);
      previous = current;
    }
  }
  disc(x: number, y: number, z: number, r: number, color: RGB) {
    const c = this.vertex([x, y, z], color);
    const ring: number[] = [];
    for (let i = 0; i < 10; i++) {
      const a = (i * Math.PI) / 5;
      ring.push(
        this.vertex([x + Math.cos(a) * r, y, z + Math.sin(a) * r], color),
      );
    }
    for (let i = 0; i < ring.length; i++)
      this.tri(c, ring[i], ring[(i + 1) % ring.length]);
  }
  crown(
    x: number,
    y: number,
    z: number,
    r: number,
    color: RGB,
    segments: number,
  ) {
    // All tree models use this shape for the crown. Shade each face of the ellipsoid separately.
    for (let band = 0; band < 4; band++)
      for (let i = 0; i < segments; i++) {
        const pt = (b: number, j: number): V3 => {
          const a = (b * Math.PI) / 4,
            t = (j * 2 * Math.PI) / segments;
          return [
            x + Math.sin(a) * Math.cos(t) * r,
            y + Math.cos(a) * r * 1.25,
            z + Math.sin(a) * Math.sin(t) * r,
          ];
        };
        const shade =
          0.68 +
          (0.27 * (1 + Math.cos((i * 2 * Math.PI) / segments - 0.8))) / 2;
        this.quad(
          pt(band, i),
          pt(band, i + 1),
          pt(band + 1, i + 1),
          pt(band + 1, i),
          color,
          0,
          1,
          1,
          shade,
        );
      }
  }
  finish(): MeshData {
    return {
      positions: new Float32Array(this.p),
      colors: new Float32Array(this.c),
      keys: new Float32Array(this.k),
      surface: new Float32Array(this.s),
      indices: new Uint32Array(this.ix),
      faceIds: this.ids,
    };
  }
}
