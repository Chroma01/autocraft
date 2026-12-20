// Nodes the cluster has lost: not Ready for longer than NODE_LOST_MS. Their kubelet is gone, so a pod there never ends and
// never finishes deleting, and a local volume pinned there (its claim's selected-node) can never be mounted again. The build and
// workspace launchers treat everything on a lost node as gone: pods there are force-deleted, a build task starts again from
// its first stage on a new volume without using an attempt or a restart, and a workspace rebuilds on a new volume from its
// base and checkpoint. A lost node's claims are no provisioner stall and its pods hold no pool back; the `nodes` health check
// names the node instead (src/health-checks.ts).
import type { KNode, KPod, KPvc } from "./kube-api.ts";

/** A node not Ready for this long counts as lost, with the pods and volumes it holds. */
export const NODE_LOST_MS = 5 * 60_000;

/** Set on a WaitForFirstConsumer claim once the scheduler picks the node its volume goes on; it stays after binding. */
export const SELECTED_NODE = "volume.kubernetes.io/selected-node";

/** Lost nodes by name, with when they stopped being Ready (ISO). */
export type LostNodes = ReadonlyMap<string, string>;

export const NO_LOST_NODES: LostNodes = new Map();

/**
 * The lost nodes among `nodes`. When every node reads as lost, none is: that is the API server's view failing, and moving work
 * would help nothing.
 */
export function lostNodes(nodes: readonly KNode[], nowMs: number): LostNodes {
  const out = new Map<string, string>();
  for (const n of nodes) {
    const ready = n.status?.conditions?.find((x) => x.type === "Ready");
    if (!ready || ready.status === "True") continue;
    const since = Date.parse(ready.lastTransitionTime ?? "");
    if (Number.isNaN(since) || nowMs - since <= NODE_LOST_MS) continue;
    out.set(n.metadata.name, new Date(since).toISOString());
  }
  return out.size === nodes.length ? NO_LOST_NODES : out;
}

// Kubelets the API server could not reach (src/build/kube-api.ts kubeletUnreachable), by node name or kubelet address: when the
// current spell began and the last failure. Such a node reads Ready and its pods run, but exec and logs through it fail, so
// new build and workspace pods go elsewhere and a seed that failed there starts again on another node; nothing on it is
// deleted. In memory: the runner is the one process that places pods, and after a restart the next failure marks it again.
const unreachableAt = new Map<string, { since: number; last: number }>();

/** A node counts as unreachable for this long after the API server last failed to reach its kubelet. */
export const KUBELET_UNREACHABLE_MS = 10 * 60_000;

/** Records that the API server could not reach the kubelet of node `nameOrAddress` (its name or its kubelet's address). */
export function markKubeletUnreachable(nameOrAddress: string, nowMs: number): void {
  for (const [k, m] of unreachableAt) if (nowMs - m.last > KUBELET_UNREACHABLE_MS) unreachableAt.delete(k);
  const m = unreachableAt.get(nameOrAddress);
  unreachableAt.set(nameOrAddress, { since: m?.since ?? nowMs, last: nowMs });
}

/** Nodes whose kubelet the API server cannot reach, by name, with when the spell began (ISO). */
export type UnreachableNodes = ReadonlyMap<string, string>;

/**
 * The nodes among `nodes`, lost ones aside, marked unreachable within KUBELET_UNREACHABLE_MS. When every other node reads as
 * unreachable, none is, as for lostNodes.
 */
export function unreachableNodes(nodes: readonly KNode[], lost: LostNodes, nowMs: number): UnreachableNodes {
  const out = new Map<string, string>();
  const live = nodes.filter((n) => !lost.has(n.metadata.name));
  for (const n of live) {
    let since = Infinity;
    for (const k of [n.metadata.name, ...(n.status?.addresses ?? []).map((a) => a.address)]) {
      const m = unreachableAt.get(k);
      if (m && nowMs - m.last <= KUBELET_UNREACHABLE_MS) since = Math.min(since, m.since);
    }
    if (since !== Infinity) out.set(n.metadata.name, new Date(since).toISOString());
  }
  return out.size === live.length ? NO_LOST_NODES : out;
}

/** The lost and the unreachable nodes. */
export type NodeTrouble = { lost: LostNodes; unreachable: UnreachableNodes };

const NO_NODE_TROUBLE: NodeTrouble = { lost: NO_LOST_NODES, unreachable: NO_LOST_NODES };

/** The lost and unreachable nodes, or none when the nodes cannot be read (the launchers then wait as before). */
export async function readNodeTrouble(api: { listNodes(): Promise<KNode[]> } | null | undefined, nowMs: number): Promise<NodeTrouble> {
  if (!api) return NO_NODE_TROUBLE;
  try {
    const nodes = await api.listNodes();
    const lost = lostNodes(nodes, nowMs);
    return { lost, unreachable: unreachableNodes(nodes, lost, nowMs) };
  } catch {
    return NO_NODE_TROUBLE;
  }
}

/** The node a claim's volume is pinned to, or null while none is picked. */
export const claimNode = (pvc: KPvc | undefined): string | null => pvc?.metadata.annotations?.[SELECTED_NODE] ?? null;

/** The lost node that holds a pod, its volume (`pvc`) or `node` (a kept volume's recorded node), or null. */
export function lostNodeOf(lost: LostNodes, pod: KPod | undefined, pvc: KPvc | undefined, node?: string | null): string | null {
  if (!lost.size) return null;
  for (const n of [pod?.spec?.nodeName, claimNode(pvc), node]) if (n && lost.has(n)) return n;
  return null;
}

/** Whether a pod is on a lost node: deleted, it must be deleted with no grace, as no kubelet will confirm it. */
export const onLostNode = (lost: LostNodes, pod: KPod): boolean => !!pod.spec?.nodeName && lost.has(pod.spec.nodeName);

/** The environment's health text while nodes are lost; the same each pass, so the health's `since` holds. */
export const lostNodesText = (nodes: readonly string[]): string =>
  `${nodes.length === 1 ? "Node" : "Nodes"} ${[...nodes].sort().join(", ")} ${nodes.length === 1 ? "is" : "are"} not ready; build and workspace pods run on the other nodes`;

/** The environment's health text while nodes are unreachable from the API server. */
export const unreachableNodesText = (nodes: readonly string[]): string =>
  `${nodes.length === 1 ? "Node" : "Nodes"} ${[...nodes].sort().join(", ")} ${nodes.length === 1 ? "is" : "are"} unreachable from the cluster's API server; new build and workspace pods go to the other nodes`;

/** The environment's health text for its lost and unreachable nodes alone. */
export const nodeTroubleText = (lost: readonly string[], unreachable: readonly string[]): string =>
  [lost.length ? lostNodesText(lost) : "", unreachable.length ? unreachableNodesText(unreachable) : ""].filter(Boolean).join(". ");

/** When `since` (ISO) was, as hh:mm UTC. */
export const hhmm = (since: string): string => since.slice(11, 16);
