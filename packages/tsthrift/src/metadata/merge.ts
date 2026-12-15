import {
  type GroupNode,
  type MetadataGroup,
  type PlacedNode,
  createEquivalenceChecker,
  findConflicts,
  getOrCreateBucket,
  materializeMergedMetadata,
} from "./merge-graph.ts";
import {
  type ScopeBucket,
  deepEqual,
  includeTargetScope,
  isSameMetadataContent,
  lookupIncludeInBucket,
  validateMetadataScope,
} from "./scope.ts";
import type { Metadata } from "./types.ts";

export type { MetadataGroup } from "./merge-graph.ts";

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

/**
 * Merges metadata closures from multiple loader entries.
 * Equivalent modules (same content and transitive include targets) are deduplicated,
 * while conflicting same-named/same-path modules from different closures are isolated
 * into distinct scopes with explicit cross-scope `includeScopes` links.
 */
export function mergeMetadataGroups(entries: readonly MetadataGroup[]): Metadata[] {
  if (entries.length === 0) return [];

  for (const entry of entries) {
    for (const item of entry.modules) {
      if (!isValidMetadataShape(item)) return entries.flatMap((group) => group.modules);
    }
  }
  for (const entry of entries) {
    for (const item of entry.modules) {
      validateMetadataScope(item.scope, item.includeScopes);
    }
  }
  if (entries.length === 1) return [...entries[0]!.modules];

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

  return materializeMergedMetadata(placed, nodeToPlaced);
}
