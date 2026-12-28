// `gh` for code that starts it by itself rather than through the train's `exec`: the replay puts it first on the PATH, so no process of
// it reaches the real one. Arguments: the replay's directory, then gh's own.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setOffset } from "./clock.ts";
import { FakeGithub } from "./github.ts";

const [dir, ...args] = process.argv.slice(2) as [string, ...string[]];
setOffset(Number(readFileSync(join(dir, "offset"), "utf8")));
const r = await new FakeGithub(dir).exec("gh", args);
process.stdout.write(r.stdout);
process.stderr.write(r.stderr);
process.exitCode = r.code;
