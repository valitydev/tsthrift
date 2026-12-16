import type { Metadata } from "./types.ts";

export interface ScopeBucket<T> {
  byNamespace: Map<string, T>;
  byPath: Map<string, T>;
}

/** Produces a collision-free key for a `(scope, namespace)` module identity. */
export function metadataModuleKey(namespace: string, scope?: string): string {
  return scope ? `${scope.length}:${scope}:${namespace}` : `0::${namespace}`;
}

/** Validates optional `scope` and `includeScopes` metadata fields at the runtime boundary. */
export function validateMetadataScope(scope: unknown, includeScopes: unknown): void {
  if (scope !== undefined && (typeof scope !== "string" || !scope)) {
    throw new TypeError("Invalid metadata scope");
  }
  if (includeScopes !== undefined) {
    if (!includeScopes || typeof includeScopes !== "object" || Array.isArray(includeScopes)) {
      throw new TypeError("Invalid metadata includeScopes");
    }
    for (const value of Object.values(includeScopes as Record<string, unknown>)) {
      if (typeof value !== "string") {
        throw new TypeError("Invalid metadata includeScopes");
      }
    }
  }
}

/** Returns the target scope for an include alias on a module. */
export function includeTargetScope(
  current: Pick<Metadata, "scope" | "includeScopes">,
  alias: string,
): string {
  if (current.includeScopes && Object.hasOwn(current.includeScopes, alias)) {
    return current.includeScopes[alias]!;
  }
  return current.scope ?? "";
}

/** Extracts the Thrift module basename from a POSIX include path. */
function includeBasename(includePath: string): string | undefined {
  const filename = includePath.split("/").pop();
  if (!filename) return undefined;
  return filename.endsWith(".thrift") ? filename.slice(0, -".thrift".length) : filename;
}

/** Resolves an include entry inside a scope bucket by relative path, raw path, or namespace name. */
export function lookupIncludeInBucket<T>(
  currentPath: string,
  alias: string,
  includePath: string,
  bucket: ScopeBucket<T> | undefined,
): T | undefined {
  if (!bucket) return undefined;
  const relativePath = new URL(includePath, `https://thrift.invalid/${currentPath}`).pathname.slice(
    1,
  );
  const basename = includeBasename(includePath);
  return (
    bucket.byPath.get(relativePath) ??
    bucket.byPath.get(includePath) ??
    bucket.byNamespace.get(alias) ??
    (basename ? bucket.byNamespace.get(basename) : undefined)
  );
}

/** Deep structural equality for JSON-compatible metadata values. */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  if (keysA.length !== Object.keys(objB).length) return false;
  for (const key of keysA) {
    if (!Object.hasOwn(objB, key) || !deepEqual(objA[key], objB[key])) return false;
  }
  return true;
}

/** Compares module identity, build settings, and AST while ignoring scope placement metadata. */
export function isSameMetadataContent(a: Metadata, b: Metadata): boolean {
  if (a === b) return true;
  if (a.name !== b.name || a.path !== b.path || a.metadataVersion !== b.metadataVersion) {
    return false;
  }
  return deepEqual(a.build, b.build) && deepEqual(a.ast, b.ast);
}
