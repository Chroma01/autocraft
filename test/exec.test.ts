// The process runner behind every gh and git call (src/github/exec.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { exec } from "../src/github/exec.ts";

test("a command that writes without end is ended, and its caller gets a failure and none of the output", async () => {
  const said = await exec("yes", [], { maxOut: 100_000, inherit: true });
  assert.ok(said.over && said.code !== 0 && said.signal && said.stdout === "", JSON.stringify({ ...said, stdout: said.stdout.length }));
  assert.match(said.stderr, /yes wrote more than 100000 bytes/);
  assert.equal((await exec("echo", ["short"], { maxOut: 100_000, inherit: true })).stdout, "short\n");
});

test("a character that the process writes in two parts arrives whole", async () => {
  const halves = `const b = Buffer.from("→"); process.stdout.write(b.subarray(0, 1)); setTimeout(() => process.stdout.write(b.subarray(1)), 100);`;
  assert.equal((await exec(process.execPath, ["-e", halves], { inherit: true })).stdout, "→");
});
