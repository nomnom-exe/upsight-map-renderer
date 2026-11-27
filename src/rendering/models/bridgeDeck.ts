/** Bridge slabs in local metres. Mapped roads establish alignment and grade.
 * Thickness and pedestrian edge rails are illustrative. The source provides no pier locations. */
import { MeshWriter, rgb, ribbonJoin, type RGB, type V2, type V3 } from "./MeshWriter.js";

const pedestrianThickness = .28, roadThickness = .5;
const edge = rgb("#86918d"), underside = rgb("#747f7b"), steel = rgb("#71817d");
type CrossSection = { left: V2; right: V2; y: number; depth: number };

function at(p: V2, y: number): V3 { return [p[0], y, p[1]]; }
function between(a: V2, b: V2, t: number): V2 { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]; }

function crossFace(w: MeshWriter, left: V2, right: V2, low: number, high: number) {
  if (Math.abs(high - low) > .001) w.quad(at(left, low), at(right, low), at(right, high), at(left, high), edge);
}

/** Use horizontal treads only on a mapped stair flight with a supported rise.
 * A landing stays level, and the centreline profile still defines the two ends. */
function slab(w: MeshWriter, a: CrossSection, b: CrossSection, color: RGB | undefined, steps: number) {
  const bottom0 = a.y - a.depth, bottom1 = b.y - b.depth;
  w.quad(at(a.left, bottom0), at(b.left, bottom1), at(b.right, bottom1), at(a.right, bottom0), underside);
  const sections = Math.max(1, steps), rise = b.y - a.y;
  let left = a.left, right = a.right, lastTop = a.y;
  for (let i = 0; i < sections; i++) {
    const end = (i + 1) / sections;
    const nextLeft = between(a.left, b.left, end), nextRight = between(a.right, b.right, end);
    const base0 = a.y + rise * i / sections, base1 = a.y + rise * end;
    // Half-risers at both ends keep reversed ways geometrically equivalent.
    const y0 = steps ? (base0 + base1) / 2 : base0, y1 = steps ? y0 : base1;
    crossFace(w, left, right, lastTop, y0);
    if (color) w.quad(at(left, y0), at(right, y0), at(nextRight, y1), at(nextLeft, y1), color);
    const low0 = bottom0 + (bottom1 - bottom0) * i / sections, low1 = bottom0 + (bottom1 - bottom0) * end;
    w.quad(at(left, low0), at(nextLeft, low1), at(nextLeft, y1), at(left, y0), edge);
    w.quad(at(right, low0), at(nextRight, low1), at(nextRight, y1), at(right, y0), edge);
    left = nextLeft; right = nextRight; lastTop = y1;
  }
  crossFace(w, b.left, b.right, lastTop, b.y);
}

function handrail(w: MeshWriter, from: V2, to: V2, y0: number, y1: number, posts: number, first: boolean) {
  const dx = to[0] - from[0], dz = to[1] - from[1], length = Math.hypot(dx, dz);
  if (length < .02) return;
  const nx = -.045 * dz / length, nz = .045 * dx / length;
  const a: V2 = [from[0] + nx, from[1] + nz], b: V2 = [to[0] + nx, to[1] + nz];
  const c: V2 = [to[0] - nx, to[1] - nz], d: V2 = [from[0] - nx, from[1] - nz];
  w.quad(at(a, y0 + 1.02), at(b, y1 + 1.02), at(c, y1 + 1.02), at(d, y0 + 1.02), steel);
  w.quad(at(a, y0 + .94), at(b, y1 + .94), at(b, y1 + 1.02), at(a, y0 + 1.02), steel);
  w.quad(at(d, y0 + .94), at(c, y1 + .94), at(c, y1 + 1.02), at(d, y0 + 1.02), steel);
  // Posts sit in the side of the slab, including on flights. None extend down
  // into the road underneath. One shared endpoint post suffices at each bend.
  if (!posts) return;
  for (let j = first ? 0 : 1; j <= posts; j++) {
    const t = j / posts, p = between(from, to, t);
    w.box(p[0], y0 + (y1 - y0) * t - .10, p[1], .075, 1.08, .075, steel);
  }
}

export function bridgeDeck(w: MeshWriter, points: readonly V2[], heights: readonly number[],
  width: number, color: RGB, kind: "motor" | "approach" | "walk" | "stairs", detail: 0 | 1,
  sidewalk?: "left" | "right" | "both", groundSurface = 0) {
  const line = points.map((p, i) => ({ p, y: heights[i] })).filter((row, i) =>
    !i || Math.hypot(row.p[0] - points[i - 1][0], row.p[1] - points[i - 1][1]) > .001);
  if (line.length < 2) return;
  const walk = kind === "stairs" || kind === "walk";
  const closed = line.length > 3 && line[0].y === line[line.length - 1].y &&
    Math.hypot(line[0].p[0] - line[line.length - 1].p[0], line[0].p[1] - line[line.length - 1].p[1]) <= .001;
  const leftWidth = width / 2 + (sidewalk && sidewalk !== "right" ? 1.2 : 0);
  const rightWidth = width / 2 + (sidewalk && sidewalk !== "left" ? 1.2 : 0);
  let previous: CrossSection | undefined;
  let remainingTreads = 96, remainingPostPairs = 48;
  for (let i = 0; i < line.length; i++) {
    const { p, y } = line[i];
    // An inferred approach can reach the ground between mapped bridge spans.
    const thickness = kind === "approach" ? Math.min(roadThickness, Math.max(0, y - groundSurface))
      : walk ? pedestrianThickness : roadThickness;
    const [nx, nz, scale] = ribbonJoin(
      line[i - 1]?.p ?? (closed ? line[line.length - 2].p : undefined),
      p, line[i + 1]?.p ?? (closed ? line[1].p : undefined));
    const section: CrossSection = {
      left: [p[0] + nx * leftWidth * scale, p[1] + nz * leftWidth * scale],
      right: [p[0] - nx * rightWidth * scale, p[1] - nz * rightWidth * scale], y, depth: thickness
    };
    if (!closed && (!previous || i === line.length - 1)) {
      // Separate mapped ways can turn at a shared node. Keep the original road
      // cap footprint and close its rim and underside, including on a slope.
      const adjacent = line[i ? i - 1 : 1].p;
      w.ribbonCap(p, adjacent, y, width / 2, color, 0, walk ? 0 : detail ? 14 : 15, thickness > .001 ? { thickness, underside, edge } : undefined);
      if (sidewalk) {
        // The asymmetrical sidewalk shoulders end at the original cross-section.
        const extent = width * scale / 2;
        if (sidewalk !== "right") crossFace(w, section.left, [p[0] + nx * extent, p[1] + nz * extent], y - thickness, y);
        if (sidewalk !== "left") crossFace(w, [p[0] - nx * extent, p[1] - nz * extent], section.right, y - thickness, y);
      }
    }
    if (previous) {
      const run = Math.hypot(p[0] - line[i - 1].p[0], p[1] - line[i - 1].p[1]);
      const rise = Math.abs(y - previous.y);
      const wanted = detail && kind === "stairs" && rise >= .15 ? Math.ceil(rise / .18) : 0;
      const steps = wanted <= remainingTreads && run >= wanted * .18 ? wanted : 0;
      remainingTreads -= steps;
      if (previous.depth > .001 || thickness > .001) slab(w, previous, section, walk ? color : undefined, steps);
      if (detail && walk) {
        const posts = Math.min(remainingPostPairs, Math.max(1, Math.ceil(run / 2.4)));
        for (const side of ["left", "right"] as const)
          handrail(w, previous[side], section[side], previous.y, y, posts, i === 1);
        remainingPostPairs -= posts;
      }
    }
    previous = section;
  }
}
