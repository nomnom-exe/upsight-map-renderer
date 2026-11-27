import { expect, it, vi } from "vitest";
import { SceneStore } from "@upsight/map-renderer/geo/SceneStore";
import { DEFAULT_STYLE, type GeoFeature } from "@upsight/map-renderer/geo/types";
import { featureExtent } from "@upsight/map-renderer/geo/math";
import { validateFeature } from "@upsight/map-renderer/geo/validation";
import { BatchIndex } from "@upsight/map-renderer/rendering/BatchIndex";
import { buildGeometry } from "@upsight/map-renderer/rendering/geometry";
import { indexGeometryBuilders, type BatchedGeometryBuilder } from "@upsight/map-renderer/rendering/batchedGeometry";
import { GeometryBuilder, type BuildRequest, type BuildResponse, type GeometryWorker } from "@upsight/map-renderer/rendering/GeometryBuilder";
import { installGeometryWorker } from "@upsight/map-renderer/rendering/geometryWorker";

const marker: GeoFeature = {
  id: "survey:marker", source: "survey", layer: "scenario", label: "Marker",
  geometry: { type: "Point", coordinates: [103.8, 1.3] },
  style: DEFAULT_STYLE, properties: {}, model: { kind: "batched", rendererId: "survey-marker", boundsPadding: 30 },
};
const basic = { ...marker, id: "survey:base", model: undefined };
const recipe: BatchedGeometryBuilder = { id: "survey-marker", build(feature, { writer, project, detail }) {
  if (feature.geometry.type !== "Point") throw new Error("Expected point.");
  const [x, z] = project(feature.geometry.coordinates);
  writer.box(x + 2, 0, z, 1, detail ? 3 : 1, 1, [1, 0, 0]);
} };
const registry = indexGeometryBuilders([recipe]);
const request = {
  features: [marker, basic], origin: [103.8, 1.3] as const, keys: [[marker.id, 11], [basic.id, 2]] as [string, number][], detail: 1 as const,
};

// Exercise the installed worker entry with real request and transferable response clones.
class LoopbackWorker implements GeometryWorker {
  onmessage: GeometryWorker["onmessage"] = null;
  onerror: GeometryWorker["onerror"] = null;
  terminate = vi.fn();
  private scope = new EventTarget();
  constructor(builders: readonly BatchedGeometryBuilder[]) {
    installGeometryWorker(Object.assign(this.scope, { postMessage: (response: BuildResponse, options: StructuredSerializeOptions) => {
      const transferred = structuredClone(response, options);
      queueMicrotask(() => this.onmessage?.(new MessageEvent("message", { data: transferred })));
    } }), builders);
  }
  postMessage(req: BuildRequest) {
    this.scope.dispatchEvent(new MessageEvent("message", { data: structuredClone(req) }));
  }
}

it("shares mixed cell geometry, budgets and picking between the worker and fallback", async () => {
  const report = vi.fn(), worker = new LoopbackWorker([recipe]), queued = new GeometryBuilder(worker, 1e6, registry, report);
  const fallback = new GeometryBuilder(null, 1e6, registry);
  try {
    const { data } = await queued.build(request);
    expect(queued.mode).toBe("worker");
    expect(data).toEqual((await fallback.build(request)).data);
    expect(new Set(data.faceIds)).toEqual(new Set([basic.id, marker.id]));
    expect(new Set(data.keys)).toEqual(new Set([2, 11]));
    expect(data.faceIds).toHaveLength(data.indices.length / 3);
    const changed = await queued.build({ ...request, keys: [[marker.id, 22], [basic.id, 3]] });
    expect(changed.data.positions).toBe(data.positions);
    expect(new Set(changed.data.keys)).toEqual(new Set([22, 3]));
    expect((await queued.build({ ...request, detail: 0 })).data.positions).not.toEqual(data.positions);
    expect(queued.cachedBytes).toBeGreaterThan(0);
    queued.setCacheLimit(0);
    expect(queued.cachedBytes).toBe(0);
    expect(report).not.toHaveBeenCalled();
  } finally { queued.dispose(); fallback.dispose(); }
  expect(worker.terminate).toHaveBeenCalledTimes(1);
});

it("preserves adjacent geometry and drains queued work when the worker is missing the host recipe", async () => {
  const worker = new LoopbackWorker([]), report = vi.fn(), queued = new GeometryBuilder(worker, 1e6, registry, report);
  try {
    const first = queued.build(request), next = queued.build({ ...request, detail: 0 });
    for (const { data } of await Promise.all([first, next])) expect(new Set(data.faceIds)).toEqual(new Set([marker.id, basic.id]));
    expect(queued.mode).toBe("main-thread fallback");
    expect(queued.pending).toBe(0);
    expect(report).toHaveBeenCalledTimes(1);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  } finally { queued.dispose(); }
});

it("retries a mixed cell if an older worker claims success but lacks batched geometry support", async () => {
  const worker = new LoopbackWorker([recipe]), report = vi.fn();
  worker.postMessage = req => {
    const data = buildGeometry([basic], request.origin, () => 2, req.detail);
    worker.onmessage?.(new MessageEvent("message", { data: { id: req.id, data, buildMs: 1 } }));
  };
  const queued = new GeometryBuilder(worker, 1e6, registry, report);
  try {
    expect(new Set((await queued.build(request)).data.faceIds)).toEqual(new Set([marker.id, basic.id]));
    expect(report).toHaveBeenCalledTimes(1);
  } finally { queued.dispose(); }
});

it("validates registration and feature padding and skips only unavailable recipes when indexing mixed cells", () => {
  expect(() => indexGeometryBuilders([recipe, recipe])).toThrow(/unique/);
  expect(() => indexGeometryBuilders([{ ...recipe, id: "../path" }])).toThrow();
  expect(() => validateFeature({ ...marker, model: { kind: "batched" } })).toThrow();
  expect(() => validateFeature({ ...marker, model: { ...marker.model!, boundsPadding: -2 } })).toThrow();
  expect(() => validateFeature({ ...marker, model: { kind: "custom", rendererId: "demo", boundsPadding: 0 } })).toThrow();
  const bent: GeoFeature = { ...marker, model: { kind: "batched", rendererId: recipe.id },
    geometry: { type: "LineString", coordinates: [[103.8, 1.3], [103.8, 1.31]] }, style: { ...DEFAULT_STYLE, width: 8 } };
  expect(featureExtent(bent)).toEqual(featureExtent({ ...bent, model: { kind: "line" } }));
  const store = new SceneStore(), report = vi.fn(), index = new BatchIndex(registry, report);
  const missing = { ...marker, id: "survey:missing", model: { kind: "batched", rendererId: "unavailable" } } as const;
  store.replaceSource({ id: "survey", label: "Survey", status: "local", attribution: "" }, [basic, marker, missing]);
  index.sync(store, [basic.id, marker.id, missing.id]); index.sync(store, [missing.id]);
  expect(report).toHaveBeenCalledTimes(1);
  const batches = [...index.batches.values()];
  expect(batches).toHaveLength(1);
  expect([...batches[0].features.keys()]).toEqual([basic.id, marker.id]);
  expect(batches[0].extent).toEqual(featureExtent(marker));
  expect(batches[0].extent.east).toBeGreaterThan(featureExtent(basic).east);
  store.replaceSource({ id: "survey", label: "Survey", status: "local", attribution: "" }, [basic]);
  index.sync(store, [marker.id]); expect(batches[0].extent).toEqual(featureExtent(basic));
});

it("allows applications to migrate saved recipes before validation and keeps imports atomic", () => {
  const migrate = vi.fn((old: unknown) => {
    const f = old as GeoFeature;
    return f.properties.legacy === true ? { ...f, model: marker.model } : f;
  });
  const store = new SceneStore({ migrateImportedFeature: migrate });
  const doc = (rows: unknown[]) => JSON.stringify({ version: 1, overrides: rows });
  const old = { ...marker, model: { kind: "obsolete" }, properties: { legacy: true } };
  store.importScenario(doc([[marker.id, old], ["dropped", null]]));
  expect(migrate).toHaveBeenCalledTimes(1);
  expect(store.get(marker.id)?.model).toEqual(marker.model);
  const saved = store.exportScenario();
  expect(() => store.importScenario(doc([[basic.id, basic], ["other", old]]))).toThrow(/ID mismatch/);
  expect(store.exportScenario()).toBe(saved);
  expect(() => store.importScenario(doc([[marker.id, { ...old, style: { ...old.style, width: -5 } }]]))).toThrow();
});
