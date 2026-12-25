import { isolatedHost } from "./aot-host.ts";

await isolatedHost("tests/aot/probe.ts", async visit => {
  console.log(JSON.stringify(await visit("source")));
});
