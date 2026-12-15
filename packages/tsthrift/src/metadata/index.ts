import {
  type ScopeBucket,
  includeTargetScope,
  lookupIncludeInBucket,
  metadataModuleKey,
  validateMetadataScope,
} from "./scope.ts";
import { validateThriftAst } from "./validate-ast.ts";
import type { BinaryMode, Field, Metadata, Method, ValueType } from "./types.ts";

export type ResolvedEntity =
  | { kind: "primitive"; type: string }
  | { kind: "complex"; type: Exclude<ValueType, string>; namespace: string; scope?: string }
  | { kind: "enum"; namespace: string; name: string; scope?: string }
  | {
      kind: "struct" | "union" | "exception";
      namespace: string;
      name: string;
      fields: Field[];
      scope?: string;
    };

const PRIMITIVE_TYPES = new Set([
  "bool",
  "byte",
  "i8",
  "i16",
  "i32",
  "i64",
  "double",
  "string",
  "binary",
  "uuid",
]);

export class MetadataIndex {
  private scopes = new Map<string, ScopeBucket<Metadata>>();

  constructor(metadata: Metadata[] = []) {
    for (const item of metadata) {
      if (
        !item ||
        typeof item.name !== "string" ||
        !item.name ||
        typeof item.path !== "string" ||
        !item.path
      )
        throw new TypeError("Invalid metadata module identity");
      if (item.metadataVersion !== undefined && item.metadataVersion !== 1)
        throw new TypeError("Unsupported metadata version");
      validateMetadataScope(item.scope, item.includeScopes);
      validateThriftAst(item.ast);
      const scope = item.scope ?? "";
      let bucket = this.scopes.get(scope);
      if (!bucket) {
        bucket = { byNamespace: new Map(), byPath: new Map() };
        this.scopes.set(scope, bucket);
      }
      if (bucket.byNamespace.has(item.name) || bucket.byPath.has(item.path)) {
        const suffix = scope ? ` in scope ${scope}` : "";
        throw new Error(`Duplicate metadata module: ${item.name} (${item.path})${suffix}`);
      }
      bucket.byNamespace.set(item.name, item);
      bucket.byPath.set(item.path, item);
    }
  }

  validateBuild(
    i64: "bigint" | "number",
    lowerCaseMethods: boolean,
    binary: BinaryMode = "base64",
  ): void {
    for (const bucket of this.scopes.values()) {
      for (const item of bucket.byNamespace.values()) {
        if (
          item.build &&
          (item.build.i64 !== i64 ||
            item.build.lowerCaseMethods !== lowerCaseMethods ||
            (item.build.binary ?? "uint8array") !== binary)
        ) {
          throw new TypeError(`Incompatible generated settings for ${item.name}`);
        }
      }
    }
  }

  getMetadata(namespace: string, scope?: string): Metadata | undefined {
    return this.scopes.get(scope ?? "")?.byNamespace.get(namespace);
  }

  resolveType(
    rawType: ValueType,
    currentNamespace: string,
    seen: Set<string> = new Set<string>(),
    currentScope?: string,
  ): ResolvedEntity {
    const scope = currentScope || undefined;
    if (typeof rawType === "object") {
      return scope
        ? { kind: "complex", type: rawType, namespace: currentNamespace, scope }
        : { kind: "complex", type: rawType, namespace: currentNamespace };
    }

    if (PRIMITIVE_TYPES.has(rawType)) {
      return { kind: "primitive", type: rawType };
    }

    const {
      namespace,
      name,
      scope: targetScope,
    } = this.resolveName(rawType, currentNamespace, scope);
    const key = `${metadataModuleKey(namespace, targetScope)}.${name}`;
    if (seen.has(key)) {
      throw new Error(`Circular typedef detected for ${namespace}.${name}`);
    }
    seen.add(key);

    const meta = this.getMetadata(namespace, targetScope);
    if (!meta) {
      return { kind: "primitive", type: rawType };
    }

    const typedef = Object.hasOwn(meta.ast.typedef ?? {}, name)
      ? meta.ast.typedef![name]
      : undefined;
    if (typedef) {
      return this.resolveType(typedef.type, namespace, seen, targetScope);
    }

    const scopeField = targetScope ? { scope: targetScope } : {};
    if (Object.hasOwn(meta.ast.enum ?? {}, name)) {
      return { kind: "enum", namespace, name, ...scopeField };
    }
    if (Object.hasOwn(meta.ast.struct ?? {}, name)) {
      return { kind: "struct", namespace, name, fields: meta.ast.struct![name]!, ...scopeField };
    }
    if (Object.hasOwn(meta.ast.union ?? {}, name)) {
      return { kind: "union", namespace, name, fields: meta.ast.union![name]!, ...scopeField };
    }
    if (Object.hasOwn(meta.ast.exception ?? {}, name)) {
      return {
        kind: "exception",
        namespace,
        name,
        fields: meta.ast.exception![name]!,
        ...scopeField,
      };
    }

    return { kind: "primitive", type: rawType };
  }

  resolveName(
    typeName: string,
    currentNamespace: string,
    currentScope?: string,
  ): { namespace: string; name: string; scope?: string } {
    const scope = currentScope || undefined;
    if (!typeName.includes(".")) {
      return scope
        ? { namespace: currentNamespace, name: typeName, scope }
        : { namespace: currentNamespace, name: typeName };
    }
    const [prefix, actualName] = typeName.split(".", 2);
    const currentMeta = this.getMetadata(currentNamespace, scope);
    const include = currentMeta?.ast.include?.[prefix!];
    if (include && currentMeta) {
      const targetScope = includeTargetScope(currentMeta, prefix!);
      const targetMeta = lookupIncludeInBucket(
        currentMeta.path,
        prefix!,
        include.path,
        this.scopes.get(targetScope),
      );
      if (targetMeta) {
        return targetMeta.scope
          ? { namespace: targetMeta.name, name: actualName!, scope: targetMeta.scope }
          : { namespace: targetMeta.name, name: actualName! };
      }
    }
    throw new Error(`Unknown include ${prefix} in ${currentNamespace}`);
  }

  getMethod(
    namespace: string,
    serviceName: string,
    methodName: string,
    seen: Set<string> = new Set<string>(),
    scope?: string,
  ): { method: Method; namespace: string; scope?: string } | undefined {
    const normalizedScope = scope || undefined;
    const key = `${metadataModuleKey(namespace, normalizedScope)}.${serviceName}`;
    if (seen.has(key)) {
      return undefined;
    }
    seen.add(key);

    const meta = this.getMetadata(namespace, normalizedScope);
    if (!meta) {
      return undefined;
    }

    const service = meta.ast.service?.[serviceName];
    if (!service) {
      return undefined;
    }

    const method = service.functions?.[methodName];
    if (method) {
      return normalizedScope
        ? { method, namespace, scope: normalizedScope }
        : { method, namespace };
    }

    if (service.extends) {
      const parent = this.resolveName(service.extends, namespace, normalizedScope);
      return this.getMethod(parent.namespace, parent.name, methodName, seen, parent.scope);
    }

    return undefined;
  }
}
