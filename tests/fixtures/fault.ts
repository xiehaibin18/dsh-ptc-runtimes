// Scripted child for fault-injection tests: speaks the shared runtime's JSON-lines protocol.
const out = (frame: unknown) => process.stdout.write(JSON.stringify(frame) + "\n");
let retained = 0;
let mode = "";
let pending = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: Buffer | string) => {
  pending += chunk.toString();
  for (let cut = pending.indexOf("\n"); cut >= 0; cut = pending.indexOf("\n")) {
    const line = pending.slice(0, cut);
    pending = pending.slice(cut + 1);
    const frame = JSON.parse(line) as Record<string, unknown>;
    if (frame.type === "reply") {
      if (mode === "exit-in-call") process.exit(7);
      continue;
    }
    if (frame.type !== "run") continue;
    const run = frame.run;
    const code = String(frame.code);
    const bindings = frame.bindings as { global: string; functions: string[] }[];
    mode = code;
    if (code === "increment") out({ run, type: "done", value: (retained += 1) });
    else if (code === "exit-in-call" || code === "duplicate-call") {
      const [namespace] = bindings;
      const call = { run, type: "call", id: 1, global: namespace!.global, name: namespace!.functions[0], args: null };
      out(call);
      if (code === "duplicate-call") out(call);
    } else if (code === "mismatched-run") out({ run: (run as number) + 7, type: "done", value: "forged" });
    else if (code === "malformed-json") process.stdout.write("{not json\n");
    else if (code === "unknown-packet") out({ run, type: "bogus" });
    else if (code === "oversized") out({ run, type: "output", text: "z".repeat(8192) });
    else if (code === "unknown-image") out({ run, type: "output", image: "not-issued" });
    else out({ run, type: "done", value: code });
  }
});
