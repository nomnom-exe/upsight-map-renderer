/** Application geometry recipes share the renderer's worker, cell mesh, material and picking IDs. */
import type { GeoFeature, Position } from "../geo/types.js";
import type { MeshWriter, V2 } from "./models/MeshWriter.js";

export { MeshWriter, rgb, ribbonJoin } from "./models/MeshWriter.js";
export type { RGB, V2, V3 } from "./models/MeshWriter.js";

export interface BatchedGeometryContext {
  readonly writer: MeshWriter;
  /** Convert WGS84 coordinates to local metres around this cell's origin. */
  readonly project: (position: Position) => V2;
  readonly detail: 0 | 1;
}
export interface BatchedGeometryBuilder {
  readonly id: string;
  /** Append geometry synchronously. The renderer sets the writer's feature ID, picking key and point heading. */
  build(feature: GeoFeature, context: BatchedGeometryContext): void;
}

export function indexGeometryBuilders(builders: readonly BatchedGeometryBuilder[] = []): ReadonlyMap<string, BatchedGeometryBuilder> {
  const result = new Map<string, BatchedGeometryBuilder>();
  for (const builder of builders) {
    if (!builder || typeof builder.id !== "string" || !/^[a-z][\w.-]{0,50}$/.test(builder.id) ||
        typeof builder.build !== "function" || result.has(builder.id)) {
      throw new Error("Geometry builders need a valid, unique ID and a build function.");
    }
    result.set(builder.id, builder);
  }
  return result;
}

/** Signals a host/worker registry mismatch so the scheduler can retry with the host registry. */
export class MissingGeometryBuilder extends Error {
  constructor(id: string | undefined) {
    super(`No registered geometry builder for ${id}.`);
  }
}
