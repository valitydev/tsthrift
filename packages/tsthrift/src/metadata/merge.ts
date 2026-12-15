import {
  type ScopeBucket,
  deepEqual,
  includeTargetScope,
  isSameMetadataContent,
  lookupIncludeInBucket,
  validateMetadataScope,
} from "./scope.ts";
import type { Metadata } from "./types.ts";

/** One loader entry's metadata closure to merge with sibling entries. */
export interface MetadataGroup {
  entryName: string;
  modules: readonly Metadata[];
}

interface GroupNode {
  id: number;
  entryName: string;
  metadata: Metadata;
  originalScope: string;
  isEntryRoot: boolean;
  edges: Map<string, GroupNode>;
}

interface PlacedNode {
  rep: GroupNode;
  scope: string;
}

function getOrCreateBucket<T>(map: Map<string, ScopeBucket<T>>, scope: string): ScopeBucket<T> {
  let bucket = map.get(scope);
  if (!bucket) {
    bucket = { byNamespace: new Map(), byPath: new Map() };
    map.set(scope, bucket);
  }
  return bucket;
}

function isValidMetadataShape(item: Metadata): boolean {
  return Boolean(
    item &&
    typeof item === "object" &&
    typeof item.name === "string" &&
    item.name &&
    typeof item.path === "string" &&
    item.path &&
    item.ast &&
    typeof item.ast === "object",
  );
}

function createEquivalenceChecker(): (a: GroupNode, b: GroupNode) => boolean {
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

function findConflicts(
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

function materialize(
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

/**
 * Merges metadata closures from multiple loader entries.
 * Equivalent modules (same content and transitive include targets) are deduplicated,
 * while conflicting same-named/same-path modules from different closures are isolated
 * into distinct scopes with explicit cross-scope `includeScopes` links.
 */
export function mergeMetadataGroups(entries: readonly MetadataGroup[]): Metadata[] {
  if (entries.length === 0) return [];
  if (entries.length === 1) return [...entries[0]!.modules];

  for (const entry of entries) {
    for (const item of entry.modules) {
      if (!isValidMetadataShape(item)) return entries.flatMap((group) => group.modules);
      validateMetadataScope(item.scope, item.includeScopes);
    }
  }

  let nextId = 0;
  let hasPreexistingScopes = false;
  const allNodes: GroupNode[] = [];
  const rootBucket: ScopeBucket<GroupNode> = { byNamespace: new Map(), byPath: new Map() };
  const parsedGroups: { nodes: GroupNode[]; byScope: Map<string, ScopeBucket<GroupNode>> }[] = [];

  for (const entry of entries) {
    const groupNodes: GroupNode[] = [];
    const byScope = new Map<string, ScopeBucket<GroupNode>>();
    for (const metadata of entry.modules) {
      const originalScope = metadata.scope ?? "";
      if (originalScope !== "" || metadata.includeScopes !== undefined) hasPreexistingScopes = true;
      const bucket = getOrCreateBucket(byScope, originalScope);
      const existing = bucket.byNamespace.get(metadata.name) ?? bucket.byPath.get(metadata.path);
      if (existing) {
        if (
          isSameMetadataContent(existing.metadata, metadata) &&
          deepEqual(existing.metadata.includeScopes, metadata.includeScopes)
        ) {
          continue;
        }
        throw new Error(`Duplicate metadata module: ${metadata.name} (${metadata.path})`);
      }
      const node: GroupNode = {
        id: nextId++,
        entryName: entry.entryName,
        metadata,
        originalScope,
        isEntryRoot: false,
        edges: new Map(),
      };
      bucket.byNamespace.set(metadata.name, node);
      bucket.byPath.set(metadata.path, node);
      groupNodes.push(node);
      allNodes.push(node);
    }
    const root =
      groupNodes.find((n) => n.originalScope === "" && n.metadata.name === entry.entryName) ??
      (groupNodes.length === 1 && groupNodes[0]!.originalScope === "" ? groupNodes[0] : undefined);
    if (root) {
      root.isEntryRoot = true;
      if (!rootBucket.byNamespace.has(root.metadata.name))
        rootBucket.byNamespace.set(root.metadata.name, root);
      if (!rootBucket.byPath.has(root.metadata.path))
        rootBucket.byPath.set(root.metadata.path, root);
    }
    parsedGroups.push({ nodes: groupNodes, byScope });
  }

  for (const group of parsedGroups) {
    for (const node of group.nodes) {
      const includes = node.metadata.ast.include;
      if (!includes || typeof includes !== "object") continue;
      for (const [alias, include] of Object.entries(includes)) {
        if (!include || typeof include.path !== "string" || !include.path) continue;
        const hasExplicitScope = Boolean(
          node.metadata.includeScopes && Object.hasOwn(node.metadata.includeScopes, alias),
        );
        const targetScope = includeTargetScope(node.metadata, alias);
        let target = lookupIncludeInBucket(
          node.metadata.path,
          alias,
          include.path,
          group.byScope.get(targetScope),
        );
        if (!target && !hasExplicitScope && node.originalScope === "") {
          target = lookupIncludeInBucket(node.metadata.path, alias, include.path, rootBucket);
        }
        if (target) node.edges.set(alias, target);
      }
    }
  }

  const areEquivalent = createEquivalenceChecker();
  const conflicts = findConflicts(allNodes, areEquivalent);
  if (!hasPreexistingScopes && conflicts.names.size === 0 && conflicts.paths.size === 0) {
    const modules = new Map<string, Metadata>();
    for (const node of allNodes) {
      if (!modules.has(node.metadata.name)) modules.set(node.metadata.name, node.metadata);
    }
    return [...modules.values()];
  }

  const placed: PlacedNode[] = [];
  const placedByName = new Map<string, PlacedNode[]>();
  const placedByScope = new Map<string, ScopeBucket<PlacedNode>>();
  const nodeToPlaced = new Map<GroupNode, PlacedNode>();

  const isReservedRoot = (node: GroupNode): boolean => {
    if (node.isEntryRoot) return true;
    const byNameRoot = rootBucket.byNamespace.get(node.metadata.name);
    if (byNameRoot && areEquivalent(node, byNameRoot)) return true;
    const byPathRoot = rootBucket.byPath.get(node.metadata.path);
    return Boolean(byPathRoot && areEquivalent(node, byPathRoot));
  };

  const canPlaceIn = (scope: string, node: GroupNode): boolean => {
    const bucket = placedByScope.get(scope);
    if (bucket?.byNamespace.has(node.metadata.name) || bucket?.byPath.has(node.metadata.path)) {
      return false;
    }
    if (scope === "") {
      const reservedName = rootBucket.byNamespace.get(node.metadata.name);
      if (reservedName && !areEquivalent(node, reservedName)) return false;
      const reservedPath = rootBucket.byPath.get(node.metadata.path);
      if (reservedPath && !areEquivalent(node, reservedPath)) return false;
    }
    return true;
  };

  const allocateScope = (preferred: string, node: GroupNode): string => {
    const base = preferred || "scope";
    if (canPlaceIn(base, node)) return base;
    let suffix = 2;
    while (!canPlaceIn(`${base}#${suffix}`, node)) suffix++;
    return `${base}#${suffix}`;
  };

  for (const node of allNodes) {
    const candidates = placedByName.get(node.metadata.name);
    const matched = candidates?.find((item) => areEquivalent(node, item.rep));
    if (matched) {
      nodeToPlaced.set(node, matched);
      continue;
    }

    let targetScope: string;
    if (isReservedRoot(node)) {
      targetScope = canPlaceIn("", node) ? "" : allocateScope(node.entryName, node);
    } else if (node.originalScope !== "") {
      targetScope = canPlaceIn(node.originalScope, node)
        ? node.originalScope
        : allocateScope(`${node.entryName}/${node.originalScope}`, node);
    } else if (
      !conflicts.names.has(node.metadata.name) &&
      !conflicts.paths.has(node.metadata.path) &&
      canPlaceIn("", node)
    ) {
      targetScope = "";
    } else {
      targetScope = allocateScope(node.entryName, node);
    }

    const entry: PlacedNode = { rep: node, scope: targetScope };
    placed.push(entry);
    nodeToPlaced.set(node, entry);
    if (candidates) candidates.push(entry);
    else placedByName.set(node.metadata.name, [entry]);
    const bucket = getOrCreateBucket(placedByScope, targetScope);
    bucket.byNamespace.set(node.metadata.name, entry);
    bucket.byPath.set(node.metadata.path, entry);
  }

  return materialize(placed, nodeToPlaced);
}
