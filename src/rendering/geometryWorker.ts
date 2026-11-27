/** Install the geometry protocol on a host-bundled worker that imports its own trusted recipes. */
import { indexGeometryBuilders, MissingGeometryBuilder, type BatchedGeometryBuilder } from "./batchedGeometry.js";
import { buildGeometry } from "./geometry.js";
import type { BuildRequest, BuildResponse } from "./GeometryBuilder.js";

export function installGeometryWorker(
  scope: Pick<EventTarget, "addEventListener"> & { postMessage(message: BuildResponse, options: StructuredSerializeOptions): void },
  geometryBuilders: readonly BatchedGeometryBuilder[] = [],
) {
  const builders = indexGeometryBuilders(geometryBuilders);
  scope.addEventListener("message", event => {
    const request = (event as MessageEvent<BuildRequest>).data;
    try {
      const start = performance.now(), keys = new Map(request.keys);
      const data = buildGeometry(request.features, request.origin, id => keys.get(id)!, request.detail, builders);
      const transfer = [data.positions.buffer, data.colors.buffer, data.keys.buffer, data.indices.buffer] as ArrayBuffer[];
      if (data.surface) transfer.push(data.surface.buffer as ArrayBuffer);
      scope.postMessage({ id: request.id, data, buildMs: performance.now() - start, batchedGeometry: true }, { transfer });
    } catch (error) {
      scope.postMessage({ id: request.id, error: String(error), missingBuilder: error instanceof MissingGeometryBuilder, batchedGeometry: true }, {});
    }
  });
}
