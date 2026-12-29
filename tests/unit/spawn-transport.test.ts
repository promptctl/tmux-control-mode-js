import { spawnTmux } from "../../src/transport/spawn.js";

describe("spawnTmux", () => {
  it("accepts a send on a live transport", () => {
    // The prepended -C and -u are valid sh options. exec makes cat the owned child.
    const transport = spawnTmux(["-c", "exec cat >/dev/null"], {
      tmuxPath: "sh",
    });
    try {
      expect(transport.send("list-windows")).toEqual({ ok: true });
    } finally {
      transport.close();
    }
  });
});
