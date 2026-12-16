import { MetadataIndex } from "./index.ts";
import { metadataModuleKey } from "./scope.ts";
import type { BinaryMode, Field, I64Mode } from "./types.ts";
import {
  type MethodCodec,
  type RpcClientConfig,
  createRpcClient,
} from "../transport/rpc-client.ts";
import { struct } from "../codecs/struct.ts";
import { type MetadataSource } from "../transport/types.ts";
import { MetadataCodecs } from "./codecs.ts";
import { thriftMethodName } from "./method-name.ts";

export interface MetadataClientConfig extends RpcClientConfig {
  metadata?: MetadataSource;
  index?: MetadataIndex;
  namespace: string;
  serviceName: string;
  i64Mode?: I64Mode;
  binaryMode?: BinaryMode;
  lowerCaseMethods?: boolean;
}

/**
 * Configuration accepted by generated `create<Service>` factories; the service, namespace, binary/i64 modes
 * and method naming are fixed by the generator.
 */
export interface ServiceClientConfig extends Omit<
  MetadataClientConfig,
  "serviceName" | "namespace" | "metadata" | "i64Mode" | "binaryMode" | "lowerCaseMethods"
> {
  metadata?: MetadataClientConfig["metadata"];
}

export type DynamicThriftClient = Record<string, (...args: unknown[]) => Promise<unknown>>;

/** Builds a client entirely from metadata, without generated modules or eval. */
export async function createMetadataClient<T extends object = DynamicThriftClient>(
  config: MetadataClientConfig,
): Promise<T> {
  if (!config) throw new TypeError("Expected metadata client configuration");
  const mode = config.i64Mode ?? "bigint";
  if (mode !== "bigint" && mode !== "number") throw new Error("Unknown i64 mode");
  const binaryMode = config.binaryMode ?? "base64";
  if (binaryMode !== "base64" && binaryMode !== "uint8array")
    throw new Error("Unknown binary mode");
  let index = config.index;
  if (!index) {
    if (!config.metadata) throw new TypeError("Expected metadata or index in config");
    const loaded = await (typeof config.metadata === "function"
      ? config.metadata(config.namespace)
      : config.metadata);
    const metadata = Array.isArray(loaded) ? loaded : loaded.default;
    if (!Array.isArray(metadata)) throw new TypeError("Expected metadata array");
    index = new MetadataIndex(structuredClone(metadata));
  }
  index.validateBuild(mode, Boolean(config.lowerCaseMethods), binaryMode);
  const codecs = new MetadataCodecs(index, mode, binaryMode);
  const methods: Record<string, MethodCodec> = Object.create(null);
  const visited = new Set<string>();
  const addService = (namespace: string, name: string, scope?: string) => {
    const key = `${metadataModuleKey(namespace, scope)}.${name}`;
    const displayKey = scope ? `${scope}:${namespace}.${name}` : `${namespace}.${name}`;
    if (visited.has(key)) throw new Error(`Circular service inheritance: ${displayKey}`);
    visited.add(key);
    const service = index.getMetadata(namespace, scope)?.ast.service?.[name];
    if (!service) throw new Error(`Unknown metadata service ${displayKey}`);
    if (service.extends) {
      const parent = index.resolveName(service.extends, namespace, scope);
      addService(parent.namespace, parent.name, parent.scope);
    }
    const seenInService = new Set<string>();
    for (const method of Object.values(service.functions)) {
      const methodName = thriftMethodName(method.name, Boolean(config.lowerCaseMethods));
      if (seenInService.has(methodName)) {
        throw new Error(`Method name collision in ${displayKey}: ${methodName}`);
      }
      seenInService.add(methodName);
      if (["then", "promise"].includes(methodName))
        throw new Error(`A metadata client cannot expose the reserved method ${methodName}`);
      if (method.oneway && (method.type !== "void" || method.throws.length))
        throw new Error(`Invalid oneway method ${displayKey}.${method.name}`);
      if (method.throws.some((field) => field.id === 0 || field.name === "success"))
        throw new Error(`Exception collides with result field: ${displayKey}.${method.name}`);
      const result: Field[] =
        method.type === "void" ? [] : [{ id: 0, name: "success", type: method.type }];
      result.push(
        ...method.throws.map((field) => ({
          ...field,
          option: "optional" as const,
          defaultValue: undefined,
        })),
      );
      const args = codecs.fields(method.args, namespace, 0, scope);
      const reply = codecs.fields(result, namespace, 0, scope);
      methods[methodName] = {
        wireName: method.name,
        args: struct(`${displayKey}.${method.name}.args`, () => args),
        argumentNames: method.args.map((field) => field.name),
        result: struct(`${displayKey}.${method.name}.result`, () => reply),
        exceptions: method.throws.map((field) => {
          const typeStr = typeof field.type === "string" ? field.type : "";
          const resolved = index.resolveType(typeStr, namespace, new Set(), scope);
          if (resolved.kind !== "exception") throw new TypeError("Expected declared exception");
          return { name: field.name, type: `${resolved.namespace}.${resolved.name}` };
        }),
        returns: method.type !== "void",
        oneway: method.oneway,
      };
    }
  };
  addService(config.namespace, config.serviceName);
  return createRpcClient<T>(methods, config, config.serviceName, config.namespace);
}
