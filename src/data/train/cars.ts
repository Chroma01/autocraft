// The statements of the merge train's writes (store.ts): rows given as values, and the change of the line.
import type { Compilable } from "kysely";
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { carBranch, type Rows } from "../../train/io.ts";
import type { Action, Car, Tip } from "../../train/types.ts";

type Values = Parameters<typeof kx.valuesTable>[1];
type Cols = Parameters<typeof kx.valuesTable>[2];
export type Query = Compilable<unknown>;
/** States of a live entry, and of a car's row in merge_batches while it lives. */
export const LIVE = ["waiting", "riding"], ACTIVE = ["checking", "open"];
/** What is known of a commit nobody has read yet. */
export const UNREAD: Omit<Tip, "sha" | "tree"> = (() => { const no = { is: "unknown", why: "not read yet" } as const; return { pull: no, checks: no, conflict: no, behind: no }; })();
export const iso = (ms: number) => new Date(ms).toISOString();
export const the = <D extends Action["do"]>(actions: readonly Action[], kind: D) => actions.filter((a): a is Extract<Action, { do: D }> => a.do === kind);

/** Statements over rows given as values; none for no rows. */
export const maker = (db: Db, repo: string) => {
  const { k } = queryDb(db) as any;
  const table = (rows: Values, cols: Cols) => kx.valuesTable(db, rows, cols, "v");
  return {
    db, repo, k,
    insert: (into: string, rows: Values, cols: Cols, conflict: (oc: any) => any = (oc) => oc.doNothing()): Query[] => (rows.length
      ? [k.insertInto(into).columns(["repo", ...Object.keys(cols)]).expression(k.selectFrom(table(rows, cols)).select((eb: any) => [eb.val(repo).as("repo"), ...Object.keys(cols).map((c) => `v.${c}`)]).where(kx.literal(1), "=", 1)).onConflict(conflict)]
      : []),
    /** Sets columns of the rows of `name` whose key is the values' `key`. */
    update: (name: string, column: string, rows: Values, cols: Cols, set: (eb: any) => Record<string, unknown>, where: (q: any) => any = (q) => q): Query[] => (rows.length
      ? [where(k.updateTable(name).from(table(rows, cols)).set(set).where(`${name}.repo`, "=", repo).whereRef(`${name}.${column}`, "=", "v.key"))]
      : []),
  };
};

/** The rows of the cars' commits, and of what they stand on. No commit is named twice, and one that is a car's keeps its branch. */
function tipsOf(cars: readonly Car[]) {
  const tips = new Map([...cars.map((c) => ({ ...(c.sync ?? c.base), branch: 0 })), ...cars.map((c) => ({ ...c.tip, branch: 1 }))].map((c) => [c.sha, c]));
  return [...tips.values()].map(({ sha, tree, branch }) => ({ sha, tree, answers: JSON.stringify(UNREAD), branch }));
}

/** The cars that end and those that take their place, with their rows in merge_batches. */
export function carStatements(m: ReturnType<typeof maker>, rows: Rows, actions: readonly Action[], now: number): Query[] {
  const { k, insert, update } = m;
  const { repo } = rows, at = iso(now);
  const moves = the(actions, "cars");
  const cars = moves.flatMap((a) => a.insert), retired = moves.flatMap((a) => a.retire);
  const entry = new Map(rows.entries.map((e) => [e.id, e]));
  const members = cars.flatMap((car) => car.members.map((id, position) => ({ key: id, car: car.id, position, number: entry.get(id)?.pr ?? null, head_oid: entry.get(id)?.sha ?? null })));
  const named = (ids: readonly string[]) => (q: any) => q.where("repo", "=", repo).where("train_car", "in", ids);
  return [
    // The line is a chain at every moment: the old cars leave it first.
    ...update("train_cars", "id", retired.map((r) => ({ key: r.car, cause: r.cause })), { key: "text", cause: "text" }, (eb) => ({ state: "retired", end_cause: eb.ref("v.cause"), ended_at: now })),
    ...insert("train_cars", cars.map((c) => ({
      id: c.id, kind: c.kind, parent: c.parent ?? "", members: JSON.stringify(c.members), tip_sha: c.tip.sha, tip_tree: c.tip.tree, built_on: c.on, sync_sha: c.sync?.sha ?? null, sync_tree: c.sync?.tree ?? null,
      pin: c.pin, base_sha: c.base.sha, base_tree: c.base.tree, replaces: c.replaces, created_at: c.createdAt, state: c.state,
    })), {
      id: "text", kind: "text", parent: "text", members: "text", tip_sha: "text", tip_tree: "text", built_on: "text", sync_sha: "text", sync_tree: "text",
      pin: "text", base_sha: "text", base_tree: "text", replaces: "text", created_at: "bigint", state: "text",
    }, (oc) => oc.columns(["repo", "id"]).doNothing()),
    // Its branch is there, or is pushed again with its pull request when a deleted one's commit becomes a car. The commit of the default
    // branch that it stands on is no branch of ours, but that commit's own run says what fails without the car.
    ...insert("train_tips", tipsOf(cars), { sha: "text", tree: "text", answers: "text", branch: "bigint" }, (oc) => oc.columns(["repo", "sha"])
      .doUpdateSet((eb: any) => ({ branch: eb.case().when("excluded.branch", "=", 1).then(1).else(eb.ref("train_tips.branch")).end() }))),
    ...update("train_entries", "id", moves.flatMap((a) => a.waiting).map((key) => ({ key })), { key: "bigint" }, () => ({ state: "waiting", car_id: null }), (q) => q.where("train_entries.state", "=", "riding")),
    // A member that is out or landed stays a member; only a live one rides.
    ...update("train_entries", "id", members.map(({ key, car }) => ({ key, car })), { key: "bigint", car: "text" }, (eb) => ({
      last_car: eb.ref("v.car"), state: eb.case().when("train_entries.state", "in", LIVE).then("riding").else(eb.ref("train_entries.state")).end(),
      car_id: eb.case().when("train_entries.state", "in", LIVE).then(eb.ref("v.car")).else(null).end(),
    })),
    ...the(actions, "car state").map((a) => k.updateTable("train_cars").set({ state: a.to }).where("repo", "=", repo).where("id", "=", a.car).where("state", "in", ["testing", "landing"])),
    ...update("merge_batches", "train_car", retired.map((r) => ({ key: r.car, cause: `Ended: ${r.cause}` })), { key: "text", cause: "text" }, (eb) => ({ state: "superseded", summary: eb.ref("v.cause"), updated_at: at })),
    // The old train's sweep has nothing to clean up of these cars (pr_retired, branch_gone, runs_ended).
    ...insert("merge_batches", cars.map((c) => ({
      train_car: c.id, branch: carBranch(c.tip.sha), state: "checking", base_sha: c.on, commit_sha: c.tip.sha, root_sha: c.parent === null ? c.on : null, side: c.kind === "probe" ? 1 : 0, created_at: at, updated_at: at, pr_retired: 1, branch_gone: 1, runs_ended: 1,
    })), {
      train_car: "text", branch: "text", state: "text", base_sha: "text", commit_sha: "text", root_sha: "text", side: "bigint", created_at: "text", updated_at: "text", pr_retired: "bigint", branch_gone: "bigint", runs_ended: "bigint",
    }),
    ...(cars.length ? [k.updateTable("merge_batches").$call(named(cars.map((c) => c.id))).set((eb: any) => ({
      burst_id: eb.ref("merge_batches.id"),
      below_id: eb.selectFrom("merge_batches as p").innerJoin("train_cars as c", (j: any) => j.onRef("c.parent", "=", "p.train_car").onRef("c.repo", "=", "p.repo")).select("p.id")
        .where("p.repo", "=", repo).whereRef("c.id", "=", "merge_batches.train_car").where("p.state", "in", ACTIVE),
    }))] : []),
    ...(members.length ? [k.insertInto("merge_batch_prs").columns(["repo", "batch_id", "number", "head_oid", "position"]).expression(
      k.selectFrom(kx.valuesTable(m.db, members.filter((x) => x.number !== null).map(({ key: _, ...rest }) => rest), { car: "text", number: "bigint", head_oid: "text", position: "bigint" }, "v"))
        .innerJoin("merge_batches as b", (j: any) => j.onRef("b.train_car", "=", "v.car").on("b.repo", "=", repo)).select(["b.repo", "b.id", "v.number", "v.head_oid", "v.position"])).onConflict((oc: any) => oc.doNothing())] : []),
  ];
}
