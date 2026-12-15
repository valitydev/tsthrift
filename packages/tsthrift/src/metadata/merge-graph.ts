import { type ScopeBucket, deepEqual, includeTargetScope, isSameMetadataContent } from "./scope.ts";
import type { Metadata } from "./types.ts";

/** One loader entry's metadata closure to merge with sibling entries. */
export interface MetadataGroup {
  entryName: string;
  modules: readonly Metadata[];
}

export interface GroupNode {
  id: number;
  entryName: string;
  metadata: Metadata;
  originalScope: string;
  isEntryRoot: boolean;
  edges: Map<string, GroupNode>;
}

export interface PlacedNode {
  rep: GroupNode;
  scope: string;
}

export function getOrCreateBucket<T>(
  map: Map<string, ScopeBucket<T>>,
  scope: string,
): ScopeBucket<T> {
  let bucket = map.get(scope);
  if (!bucket) {
    bucket = { byNamespace: new Map(), byPath: new Map() };
    map.set(scope, bucket);
  }
  return bucket;
}

/** Coinductive bisimulation comparing module content and resolved transitive include graphs. */
export function createEquivalenceChecker(): (a: GroupNode, b: GroupNode) => boolean {
  const knownDifferent = new Set<string>();
  return (a, b) => {
    if (a === b) return true;
    const rootPair = a.id < b.id ? `${a.id}:${b.id}` : `${b.id}:${a.id}`;
    if (knownDifferent.has(rootPair)) return false;
    const assumed = new Set<string>();
    const check = (x: GroupNode, y: GroupNode): boolean => {
      if (x === y) return true;
      const pair = x.id < y.id ? `${x.id}:${y.id}` : `${y.id}:${x.id}`;
      if (knownDifferent.has(pair)) return false;
      if (assumed.has(pair)) return true;
      assumed.add(pair);
      if (!isSameMetadataContent(x.metadata, y.metadata)) return false;
      const includes = x.metadata.ast.include;
      if (includes && typeof includes === "object") {
        for (const alias of Object.keys(includes)) {
          const tx = x.edges.get(alias);
          const ty = y.edges.get(alias);
          if (!tx && !ty) {
            if (includeTargetScope(x.metadata, alias) !== includeTargetScope(y.metadata, alias)) {
              return false;
            }
            continue;
          }
          if (!tx || !ty || !check(tx, ty)) return false;
        }
      }
      return true;
    };
    const result = check(a, b);
    if (!result) knownDifferent.add(rootPair);
    return result;
  };
}

/** Collects module names and paths that have non-equivalent definitions across groups. */
export function findConflicts(
  allNodes: readonly GroupNode[],
  areEquivalent: (a: GroupNode, b: GroupNode) => boolean,
): { names: Set<string>; paths: Set<string> } {
  const firstByName = new Map<string, GroupNode>();
  const firstByPath = new Map<string, GroupNode>();
  const names = new Set<string>();
  const paths = new Set<string>();
  for (const node of allNodes) {
    const prevName = firstByName.get(node.metadata.name);
    if (!prevName) firstByName.set(node.metadata.name, node);
    else if (!names.has(node.metadata.name) && !areEquivalent(prevName, node)) {
      names.add(node.metadata.name);
    }
    const prevPath = firstByPath.get(node.metadata.path);
    if (!prevPath) firstByPath.set(node.metadata.path, node);
    else if (!paths.has(node.metadata.path) && !areEquivalent(prevPath, node)) {
      paths.add(node.metadata.path);
    }
  }
  return { names, paths };
}

/** Emits final `Metadata[]` with cross-scope `includeScopes` links without mutating source objects. */
export function materializeMergedMetadata(
  placed: readonly PlacedNode[],
  nodeToPlaced: ReadonlyMap<GroupNode, PlacedNode>,
): Metadata[] {
  return placed.map((entry) => {
    const orig = entry.rep.metadata;
    const nextIncludeScopes: Record<string, string> = {};
    let hasIncludeScopes = false;
    const includes = orig.ast.include;
    if (includes && typeof includes === "object") {
      for (const alias of Object.keys(includes)) {
        const targetNode = entry.rep.edges.get(alias);
        if (targetNode) {
          const targetPlaced = nodeToPlaced.get(targetNode)!;
          if (targetPlaced.scope !== entry.scope) {
            nextIncludeScopes[alias] = targetPlaced.scope;
            hasIncludeScopes = true;
          }
        } else if (orig.includeScopes && Object.hasOwn(orig.includeScopes, alias)) {
          const preserved = orig.includeScopes[alias]!;
          if (preserved !== entry.scope) {
            nextIncludeScopes[alias] = preserved;
            hasIncludeScopes = true;
          }
        }
      }
    }
    const nextScope = entry.scope || undefined;
    const finalIncludeScopes = hasIncludeScopes ? nextIncludeScopes : undefined;
    if (nextScope === orig.scope && deepEqual(finalIncludeScopes, orig.includeScopes)) {
      return orig;
    }
    const copy: Metadata = { ...orig };
    if (nextScope !== undefined) copy.scope = nextScope;
    else delete copy.scope;
    if (finalIncludeScopes !== undefined) copy.includeScopes = finalIncludeScopes;
    else delete copy.includeScopes;
    return copy;
  });
}
