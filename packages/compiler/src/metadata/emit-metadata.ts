import { type Metadata, type MetadataGroup, mergeMetadataGroups } from "@vality/tsthrift";
import type { Program, Schema } from "../schema.ts";

function toMetadata(program: Program, build?: Metadata["build"]): Metadata {
  return {
    metadataVersion: 1,
    ...(build ? { build } : {}),
    ...(program.scope ? { scope: program.scope } : {}),
    ...(program.includeScopes ? { includeScopes: { ...program.includeScopes } } : {}),
    path: program.path,
    name: program.name,
    ast: program.ast,
  };
}

/** Includes every reachable module while isolating conflicting transitive closures by scope. */
export function schemaMetadata(schema: Schema, build?: Metadata["build"]): Metadata[] {
  const roots = new Set(schema.programs);
  const groups: MetadataGroup[] = schema.programs.map((root) => {
    const visited = new Set<Program>();
    const modules: Metadata[] = [];
    const visit = (program: Program): void => {
      if (visited.has(program)) return;
      visited.add(program);
      modules.push(toMetadata(program, build));
      for (const dependency of program.includes.values()) {
        if (roots.has(dependency)) continue;
        visit(dependency);
      }
    };
    visit(root);
    return { entryName: root.name, modules };
  });
  return mergeMetadataGroups(groups);
}

export function emitMetadata(schema: Schema, build?: Metadata["build"]): string {
  return JSON.stringify(schemaMetadata(schema, build), null, 2) + "\n";
}
