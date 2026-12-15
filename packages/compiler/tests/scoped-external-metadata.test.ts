import { describe, expect, test } from "vite-plus/test";
import {
  BinaryReader,
  BinaryWriter,
  MessageType,
  createMetadataClient,
  createNamespaceLoader,
} from "@vality/tsthrift";
import type { Metadata } from "@vality/tsthrift";
import {
  compileSources,
  emitProject,
  programsFromMetadata,
  resolveProjectOptions,
  schemaMetadata,
} from "../src/index.ts";

async function buildPackageAMetadata(): Promise<Metadata[]> {
  const { metadata } = await compileSources({
    "base.thrift": `
      const string DEFAULT_LABEL = "from-pkg-a"
      struct Rational { 1: required i64 p 2: required i64 q }
      struct Shared { 1: required string a = DEFAULT_LABEL }
    `,
    "domain.thrift": `
      include "base.thrift"
      struct Payment {
        1: required base.Rational share
        2: required base.Shared shared
      }
    `,
  });
  return metadata;
}

async function buildPackageBMetadata(): Promise<Metadata[]> {
  const { metadata } = await compileSources({
    "base.thrift": `
      const i32 DEFAULT_NUM = 99
      struct Failure { 1: required string code }
      struct Shared { 1: required i32 b = DEFAULT_NUM }
    `,
    "proto/withdrawal_status.thrift": `
      include "../base.thrift"
      struct Status {
        1: required base.Failure failure
        2: required base.Shared shared
      }
    `,
  });
  return metadata;
}

describe("compiler scoped external metadata", () => {
  test("programsFromMetadata, schemaMetadata, and compileSources handle 3-level pkgD -> pkgC -> pkgA + pkgB", async () => {
    const pkgA = await buildPackageAMetadata();
    const pkgB = await buildPackageBMetadata();

    // Simulate pkgC combining legacy unscoped pkgA + pkgB via runtime loader
    const pkgCResult = await compileSources(
      {
        "bulkoped.thrift": `
          include "domain.thrift"
          include "proto/withdrawal_status.thrift"
          struct BulkRequest {
            1: required domain.Payment payment
            2: required withdrawal_status.Status status
          }
          service BulkService {
            BulkRequest echo(1: BulkRequest req)
          }
        `,
      },
      {
        external: await createNamespaceLoader({
          domain: async () => pkgA.filter((m) => m.name === "domain" || m.name === "base"),
          withdrawal_status: async () =>
            pkgB.filter((m) => m.name === "withdrawal_status" || m.name === "base"),
        })(),
      },
    );

    const pkgCMetadata = pkgCResult.metadata;
    expect(pkgCMetadata.filter((m) => m.name === "base")).toHaveLength(2);

    // Reconstruct pkgC via programsFromMetadata directly
    const reconstructed = programsFromMetadata(
      "bulkoped",
      pkgCMetadata,
      { importPath: "pkg-c/bulkoped", package: "pkg-c" },
      "pkg-c/bulkoped",
    );
    const domainProg = reconstructed.program.includes.get("domain")!;
    const statusProg = reconstructed.program.includes.get("withdrawal_status")!;
    const baseA = domainProg.includes.get("base")!;
    const baseB = statusProg.includes.get("base")!;
    expect(baseA.ast.struct?.Rational).toBeDefined();
    expect(baseA.ast.struct?.Failure).toBeUndefined();
    expect(baseB.ast.struct?.Failure).toBeDefined();
    expect(baseB.ast.struct?.Rational).toBeUndefined();
    expect(baseA.filename).not.toBe(baseB.filename);

    // Compile pkgD depending on pkgC AND declaring its own local base.thrift
    const pkgD = await compileSources(
      {
        "base.thrift": "struct LocalTag { 1: required bool active }",
        "app.thrift": `
          include "base.thrift"
          include "bulkoped.thrift"
          struct AppPayload {
            1: required base.LocalTag tag
            2: required bulkoped.BulkRequest bulk
          }
          service AppService {
            AppPayload run(1: AppPayload input)
          }
        `,
      },
      { external: pkgCMetadata },
    );

    // Emitted metadata.json preserves all 3 distinct `base` modules
    const jsonFile = emitProject(pkgD.schema, resolveProjectOptions({ models: false }))[0]!;
    const parsedJson = JSON.parse(jsonFile.content) as Metadata[];
    expect(parsedJson.filter((m) => m.name === "base")).toHaveLength(3);
    expect(
      schemaMetadata(pkgD.schema, { i64: "bigint", lowerCaseMethods: false, binary: "base64" }),
    ).toEqual(parsedJson);

    // Execute RPC round-trip verifying exact wire types for all 3 scoped `base` modules
    const payload = {
      tag: { active: true },
      bulk: {
        payment: { share: { p: 1n, q: 3n }, shared: { a: "alpha" } },
        status: { failure: { code: "err" }, shared: { b: 12 } },
      },
    };
    const client = await createMetadataClient<{
      run(input: typeof payload): Promise<typeof payload>;
    }>({
      metadata: parsedJson,
      ...pkgD.client,
      namespace: "app",
      serviceName: "AppService",
      endpoint: "unused",
      transport: async (bytes) => {
        const reader = new BinaryReader(bytes);
        const header = reader.readMessageBegin();
        expect(header.name).toBe("run");
        expect(reader.readFieldBegin()).toEqual({ type: 12, id: 1 }); // input
        expect(reader.readFieldBegin()).toEqual({ type: 12, id: 1 }); // tag
        expect(reader.readFieldBegin()).toEqual({ type: 2, id: 1 }); // active
        const active = reader.readBool();
        expect(reader.readFieldBegin().type).toBe(0); // end tag
        expect(reader.readFieldBegin()).toEqual({ type: 12, id: 2 }); // bulk
        expect(reader.readFieldBegin()).toEqual({ type: 12, id: 1 }); // payment
        expect(reader.readFieldBegin()).toEqual({ type: 12, id: 1 }); // share
        expect(reader.readFieldBegin()).toEqual({ type: 10, id: 1 });
        const p = reader.readI64();
        expect(reader.readFieldBegin()).toEqual({ type: 10, id: 2 });
        const q = reader.readI64();
        expect(reader.readFieldBegin().type).toBe(0); // end share
        expect(reader.readFieldBegin()).toEqual({ type: 12, id: 2 }); // payment.shared (pkgA)
        expect(reader.readFieldBegin()).toEqual({ type: 11, id: 1 }); // string a
        const a = reader.readString();
        expect(reader.readFieldBegin().type).toBe(0); // end payment.shared
        expect(reader.readFieldBegin().type).toBe(0); // end payment
        expect(reader.readFieldBegin()).toEqual({ type: 12, id: 2 }); // status
        expect(reader.readFieldBegin()).toEqual({ type: 12, id: 1 }); // failure
        expect(reader.readFieldBegin()).toEqual({ type: 11, id: 1 });
        const code = reader.readString();
        expect(reader.readFieldBegin().type).toBe(0); // end failure
        expect(reader.readFieldBegin()).toEqual({ type: 12, id: 2 }); // status.shared (pkgB)
        expect(reader.readFieldBegin()).toEqual({ type: 8, id: 1 }); // i32 b
        const b = reader.readI32();
        expect(reader.readFieldBegin().type).toBe(0); // end status.shared
        expect(reader.readFieldBegin().type).toBe(0); // end status
        expect(reader.readFieldBegin().type).toBe(0); // end bulk
        expect(reader.readFieldBegin().type).toBe(0); // end input
        expect(reader.readFieldBegin().type).toBe(0); // end args
        reader.assertDone();

        const writer = new BinaryWriter();
        writer.writeMessageBegin(header.name, MessageType.Reply, header.sequenceId);
        writer.writeFieldBegin(12, 0); // success
        writer.writeFieldBegin(12, 1); // tag
        writer.writeFieldBegin(2, 1);
        writer.writeBool(active);
        writer.writeFieldStop();
        writer.writeFieldBegin(12, 2); // bulk
        writer.writeFieldBegin(12, 1); // payment
        writer.writeFieldBegin(12, 1); // share
        writer.writeFieldBegin(10, 1);
        writer.writeI64(p);
        writer.writeFieldBegin(10, 2);
        writer.writeI64(q);
        writer.writeFieldStop();
        writer.writeFieldBegin(12, 2); // payment.shared
        writer.writeFieldBegin(11, 1);
        writer.writeString(a);
        writer.writeFieldStop();
        writer.writeFieldStop();
        writer.writeFieldBegin(12, 2); // status
        writer.writeFieldBegin(12, 1); // failure
        writer.writeFieldBegin(11, 1);
        writer.writeString(code);
        writer.writeFieldStop();
        writer.writeFieldBegin(12, 2); // status.shared
        writer.writeFieldBegin(8, 1);
        writer.writeI32(b);
        writer.writeFieldStop();
        writer.writeFieldStop();
        writer.writeFieldStop();
        writer.writeFieldStop();
        writer.writeFieldStop();
        return writer.finish();
      },
    });
    expect(await client.run(payload)).toEqual(payload);
  });

  test("programsFromMetadata rejects duplicate modules inside the same scope", () => {
    const dupPool: Metadata[] = [
      { name: "base", path: "base.thrift", scope: "s1", ast: {} },
      { name: "base", path: "other.thrift", scope: "s1", ast: {} },
    ];
    expect(() =>
      programsFromMetadata("base", dupPool, { importPath: "pkg/base" }, "pkg/base"),
    ).toThrow("Duplicate metadata module");
  });
});
