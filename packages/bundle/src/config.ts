import { accessSync, constants } from "node:fs";
import { isAbsolute } from "node:path";
import z from "@deepseek-ai/schemastery";
import { invalid } from "../../shared/src/bindings.ts";
import type { Options } from "../../shared/src/runtime.ts";

export const controls = {
  timeoutMs: z.number().default(30000),
  maxTimeoutMs: z.number().default(120000),
  maxOutputBytes: z.number().default(262144),
  maxMessageBytes: z.number().default(8388608),
  trim: z.boolean().default(false),
};
export const psConfig = z.object(controls);
export const jcConfig = z.object({
  ...controls, fuel: z.number().default(100000), refill: z.number().default(100000),
  maxFuel: z.number().default(100_000_000), memoryBytes: z.number().default(67108864),
});

// Only budget fields are user inputs. Executables and callbacks are never preset options.
export function budgets(options: Options, engine: "psychoscript" | "jillclimb"): Options {
  const keys = new Set(Object.keys(controls));
  if (engine === "jillclimb") for (const k of ["fuel", "refill", "maxFuel", "memoryBytes"]) keys.add(k);
  for (const [key, value] of Object.entries(options)) {
    if (!keys.has(key)) invalid(`Unsupported ${engine} option: ${key}`);
    if (key === "trim" ? typeof value !== "boolean" : !Number.isSafeInteger(value) || value < 1) invalid(`Invalid ${key}`);
  }
  if ((options.timeoutMs ?? 30000) > (options.maxTimeoutMs ?? 120000) || (options.maxTimeoutMs ?? 0) > 2147483647) invalid("Invalid timeout range");
  if ((options.maxMessageBytes ?? 0) > 64 << 20) invalid("Message budget exceeds 64 MiB");
  if ((options.maxOutputBytes ?? 262144) >= (options.maxMessageBytes ?? 8388608)) invalid("Output must fit inside a message");
  return options;
}

export function executable(path: string | null, label: string): string {
  if (!path || !isAbsolute(path)) invalid(`Missing ${label} executable`);
  accessSync(path, constants.X_OK);
  return path;
}
