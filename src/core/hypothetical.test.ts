import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HYPOTHETICAL_NOTICE } from "./hypothetical";

describe("hypothetical performance notice", () => {
  it("is the same in the browser as on the server", () => {
    const js = readFileSync(join(import.meta.dir, "../server/dashboard/hypothetical.js"), "utf8");
    expect(js).toContain(JSON.stringify(HYPOTHETICAL_NOTICE));
  });

  it("is the statement the rule prescribes", () => {
    expect(HYPOTHETICAL_NOTICE.startsWith("These results are based on simulated or hypothetical performance results")).toBe(true);
    expect(HYPOTHETICAL_NOTICE.endsWith("profits or losses similar to these being shown.")).toBe(true);
  });
});
