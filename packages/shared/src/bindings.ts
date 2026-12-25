import {
  PtcImage, PtcInspectableValue, PtcRuntimeError, RESERVED_BINDING_GLOBALS,
  RESERVED_BINDING_WORDS, RESERVED_ERROR_MEMBERS,
  type PtcBindingNamespace, type PtcJsonValue,
} from "@deepseek-ai/dsh-ptc-runtime";
import { snapshot } from "./json.ts";

export function invalid(message: string): never {
  throw new PtcRuntimeError(message, "PTC_RUNTIME_INVALID_ARGUMENT");
}

export function capture(bindings: PtcBindingNamespace[]) {
  if (!Array.isArray(bindings)) invalid("Expected binding namespaces");
  const names = new Set([...RESERVED_BINDING_GLOBALS, "globalThis", "Promise", "Object", "Error", "JSON", "Array"]);
  function claim(name: string) {
    if (typeof name !== "string" || !/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name) ||
        name.startsWith("__ptc") || name.startsWith("__dsh_ptc_") || RESERVED_BINDING_WORDS.has(name) || names.has(name)) {
      invalid(`Invalid, reserved or duplicate binding: ${name}`);
    }
    names.add(name);
  }
  return new Map(bindings.map(ns => {
    if (!ns || typeof ns.functions !== "object" || !ns.functions || Array.isArray(ns.functions)) invalid("Expected functions");
    claim(ns.global);
    const functions = new Map(Object.entries(ns.functions));
    for (const [member, fn] of functions) {
      if (!member || typeof fn !== "function") invalid(`Invalid member: ${member}`);
    }
    const errorClass = ns.errorClass && { ...ns.errorClass };
    if (errorClass !== undefined) {
      if (!errorClass) invalid("Invalid error class");
      claim(errorClass.name);
      const key = errorClass.memberNameProperty;
      if (!key || typeof key !== "string" || RESERVED_ERROR_MEMBERS.has(key)) invalid("Invalid error property");
    }
    return [ns.global, { functions, errorClass }] as const;
  }));
}

export type Images = Map<string, PtcImage["attachment"]>;

export function encode(value: PtcJsonValue, images: Images, limit: number) {
  if (value instanceof PtcImage) {
    if (images.size >= 1024) throw Error("Image handle limit reached");
    const image = crypto.randomUUID();
    images.set(image, { ...value.attachment });
    return { image };
  }
  if (value instanceof PtcInspectableValue) return { value: snapshot(value.value, limit), projection: value.text };
  return { value: snapshot(value, limit) };
}
