import { validateThriftAst } from "@vality/tsthrift";
import type { Metadata } from "@vality/tsthrift";
import type { ExternalNamespaceConfig } from "./external-namespaces.ts";
import { moduleName } from "./posix-path.ts";
import type { Program } from "./schema.ts";

interface ScopeBucket {
  byName: Map<string, Metadata>;
  byPath: Map<string, Metadata>;
}

function moduleKey(name: string, scope?: string): string {
  return scope ? `${scope.length}:${scope}:${name}` : `0::${name}`;
}

function validateScopeFields(metadata: Metadata): void {
  if (metadata.scope !== undefined && (typeof metadata.scope !== "string" || !metadata.scope)) {
    throw new TypeError("Invalid metadata scope");
  }
  if (metadata.includeScopes !== undefined) {
    if (
      !metadata.includeScopes ||
      typeof metadata.includeScopes !== "object" ||
      Array.isArray(metadata.includeScopes)
    ) {
      throw new TypeError("Invalid metadata includeScopes");
    }
    for (const value of Object.values(metadata.includeScopes)) {
      if (typeof value !== "string") throw new TypeError("Invalid metadata includeScopes");
    }
  }
}

/**
 * Reconstructs the include graph of one external module from published metadata. `source`
 * names the origin in errors, for example a package specifier.
 */
export function programsFromMetadata(
  name: string,
  pool: readonly Metadata[],
  config: ExternalNamespaceConfig,
  source: string,
): { program: Program; moduleNames: string[] } {
  const byScope = new Map<string, ScopeBucket>();
  for (const item of pool) {
    if (
      !item ||
      typeof item.name !== "string" ||
      !item.name ||
      typeof item.path !== "string" ||
      !item.path
    ) {
      throw new TypeError("Invalid metadata module identity");
    }
    validateScopeFields(item);
    const scope = item.scope ?? "";
    let bucket = byScope.get(scope);
    if (!bucket) {
      bucket = { byName: new Map(), byPath: new Map() };
      byScope.set(scope, bucket);
    }
    if (bucket.byName.has(item.name) || bucket.byPath.has(item.path)) {
      const suffix = scope ? ` in scope ${scope}` : "";
      throw new Error(`Duplicate metadata module: ${item.name} (${item.path})${suffix}`);
    }
    bucket.byName.set(item.name, item);
    bucket.byPath.set(item.path, item);
  }

  const built = new Map<string, Program>();
  const build = (metadata: Metadata): Program => {
    const key = moduleKey(metadata.name, metadata.scope);
    const existing = built.get(key);
    if (existing) return existing;
    if (metadata.metadataVersion !== undefined && metadata.metadataVersion !== 1)
      throw new TypeError("Unsupported metadata version");
    validateThriftAst(metadata.ast);
    const program: Program = {
      filename: metadata.scope
        ? `package:${config.importPath}:${metadata.scope}:${metadata.name}`
        : `package:${config.importPath}:${metadata.name}`,
      name: metadata.name,
      path: metadata.path,
      ...(metadata.scope ? { scope: metadata.scope } : {}),
      ...(metadata.includeScopes ? { includeScopes: { ...metadata.includeScopes } } : {}),
      ast: metadata.ast,
      includes: new Map(),
      external: config,
      fromPackage: true,
    };
    built.set(key, program);
    for (const [alias, include] of Object.entries(metadata.ast.include ?? {})) {
      const targetScope =
        metadata.includeScopes && Object.hasOwn(metadata.includeScopes, alias)
          ? metadata.includeScopes[alias]!
          : (metadata.scope ?? "");
      const bucket = byScope.get(targetScope);
      const relativePath = new URL(
        include.path,
        `https://thrift.invalid/${metadata.path}`,
      ).pathname.slice(1);
      const dependency =
        bucket?.byPath.get(relativePath) ??
        bucket?.byPath.get(include.path) ??
        bucket?.byName.get(alias) ??
        bucket?.byName.get(moduleName(include.path));
      if (!dependency) {
        throw new Error(
          `Package metadata for "${metadata.name}" is missing include ${include.path}`,
        );
      }
      program.includes.set(alias, build(dependency));
    }
    return program;
  };

  let target = byScope.get("")?.byName.get(name);
  if (!target) {
    const matches = pool.filter((item) => item.name === name);
    if (matches.length === 1) target = matches[0];
  }
  if (!target) throw new Error(`Package "${source}" does not provide metadata for "${name}"`);
  return { program: build(target), moduleNames: [...new Set(pool.map((item) => item.name))] };
}
