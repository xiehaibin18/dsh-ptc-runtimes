import type { PtcJsonValue } from "@deepseek-ai/dsh-ptc-runtime";

export class MessageLimit extends Error {}

// Snapshot descriptors, not JSON.stringify(value): getters, holes, symbols and toJSON
// must not silently erase or change host results. Bound expansion of aliased graphs.
export function snapshot(value: unknown, budget: number): PtcJsonValue {
  const active = new Set<object>();
  function visit(v: unknown, depth: number): PtcJsonValue {
    if (--budget < 0 || depth > 96) throw new MessageLimit("JSON exceeds bridge budget");
    if (v === null || typeof v === "boolean") return v;
    if (typeof v === "string") {
      if ((budget -= v.length) < 0) throw new MessageLimit("String exceeds bridge budget");
      return v;
    }
    if (typeof v === "number" && Number.isFinite(v) && !Object.is(v, -0)) return v;
    if (typeof v !== "object" || active.has(v)) throw Error("Expected lossless JSON");
    const array = Array.isArray(v);
    const proto = Object.getPrototypeOf(v);
    if (array ? proto !== Array.prototype : proto !== null && proto !== Object.prototype) throw Error("Expected plain JSON");
    const copy = array ? [] : Object.create(null);
    active.add(v);
    for (const key of Reflect.ownKeys(v)) {
      if (array && key === "length") continue;
      const prop = Object.getOwnPropertyDescriptor(v, key);
      if (typeof key !== "string" || !prop?.enumerable || !("value" in prop) || (array && key !== String(copy.length))) {
        throw Error("Expected lossless JSON data properties");
      }
      budget -= key.length;
      copy[key] = visit(prop.value, depth + 1);
    }
    if (array && copy.length !== v.length) throw Error("Sparse JSON array");
    active.delete(v);
    return copy;
  }
  return visit(value, 0);
}
