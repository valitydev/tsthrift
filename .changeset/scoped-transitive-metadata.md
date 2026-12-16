---
"@vality/tsthrift": patch
"@vality/tsthrift-compiler": patch
"@vality/tsthrift-cli": patch
---

Isolate conflicting same-named transitive modules loaded from different external packages instead of overwriting them by module name.

- `@vality/tsthrift`: Add optional JSON- and `structuredClone`-safe `scope` and `includeScopes` fields on `Metadata`, export `mergeMetadataGroups`, and update `createMetadataLoader` / `createNamespaceLoader` to deduplicate equivalent closures while isolating conflicting transitive modules automatically — including for already-published packages without scope metadata. Update `MetadataIndex`, `MetadataCodecs`, `evaluateDefault`, and `createMetadataClient` to resolve includes, cache codecs, evaluate defaults, and inherit services per scope while preserving plain qualified `module.Exception` error types and same-scope duplicate rejection.
- `@vality/tsthrift-compiler` & `@vality/tsthrift-cli`: Update `programsFromMetadata`, `schemaMetadata`, and `compileSources` to preserve and reconstruct scoped external module closures across multi-level `--external` package dependencies and `--metadata-json` output.
