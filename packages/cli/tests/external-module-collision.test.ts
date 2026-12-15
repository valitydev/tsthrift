import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vite-plus/test";
import { generate } from "../src/index.ts";

const execute = promisify(execFile);
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createWorkspace() {
  const dir = await mkdtemp(path.join(tmpdir(), "tsthrift-collision-"));
  directories.push(dir);
  await writeFile(path.join(dir, "package.json"), '{"type":"module"}');
  await mkdir(path.join(dir, "node_modules/@vality"), { recursive: true });
  await symlink(
    path.resolve(import.meta.dirname, "../../tsthrift"),
    path.join(dir, "node_modules/@vality/tsthrift"),
    "dir",
  );
  return dir;
}

async function publishLocalPackage(
  dir: string,
  pkgName: string,
  files: Record<string, string>,
  external?: string[],
) {
  const srcDir = path.join(dir, "src", pkgName.replace("/", "_"));
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(srcDir, rel);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  const pkgDir = path.join(dir, "node_modules", pkgName);
  const generatedDir = path.join(dir, "gen", pkgName.replace("/", "_"));
  await generate({
    input: srcDir,
    output: generatedDir,
    dist: path.join(pkgDir, "dist"),
    bundle: true,
    metadataJson: true,
    external,
  });
  await writeFile(
    path.join(pkgDir, "package.json"),
    JSON.stringify({
      name: pkgName,
      version: "1.0.0",
      type: "module",
      exports: {
        ".": { types: "./dist/index.d.mts", import: "./dist/index.mjs" },
        "./*": { types: "./dist/*/index.d.mts", import: "./dist/*/index.mjs" },
        "./*/metadata": {
          types: "./dist/*/load-metadata.d.mts",
          import: "./dist/*/load-metadata.mjs",
        },
      },
    }),
  );
  return { pkgDir, generatedDir };
}

test("end-to-end bulkoped, repairer, and 3-level pkgD with colliding external base.thrift modules", async () => {
  const dir = await createWorkspace();

  // pkgA: @test/domain-proto
  await publishLocalPackage(dir, "@test/domain-proto", {
    "base.thrift": `
      const string DEFAULT_DOMAIN_TAG = "domain-base"
      struct Rational { 1: required i64 p 2: required i64 q }
      struct Content { 1: string a = DEFAULT_DOMAIN_TAG }
      exception InvalidRequest { 1: required list<string> errors }
      service BaseSrv {
        Content checkDomain(1: Rational r) throws (1: InvalidRequest invalid)
      }
    `,
    "msgpack.thrift": `
      include "base.thrift"
      struct Box { 1: required base.Content item }
    `,
    "domain.thrift": `
      include "base.thrift"
      include "msgpack.thrift"
      struct Payment {
        1: required base.Rational share
        2: required base.Content content
        3: required msgpack.Box box
      }
      service DomainSrv extends base.BaseSrv {}
    `,
  });

  // pkgB: @test/fistful-proto
  await publishLocalPackage(dir, "@test/fistful-proto", {
    "base.thrift": `
      const i32 DEFAULT_FISTFUL_NUM = 404
      struct Failure { 1: required string code }
      struct Content { 1: i32 b = DEFAULT_FISTFUL_NUM }
      exception InvalidRequest { 1: required string reason }
    `,
    "msgpack.thrift": `
      include "base.thrift"
      struct Box { 1: required base.Content item }
    `,
    "proto/withdrawal_status.thrift": `
      include "../base.thrift"
      include "../msgpack.thrift"
      struct Status {
        1: required base.Failure failure
        2: required base.Content content
        3: required msgpack.Box box
      }
    `,
  });

  // pkgC1: bulkoped-proto (depends on @test/domain-proto and @test/fistful-proto)
  const bulkoped = await publishLocalPackage(
    dir,
    "@test/bulkoped-proto",
    {
      "bulkoped.thrift": `
        include "domain.thrift"
        include "proto/withdrawal_status.thrift"
        struct TaskAdjustment {
          1: required domain.Payment payment
          2: required withdrawal_status.Status status
        }
        service Bulkoped extends domain.DomainSrv {
          TaskAdjustment createTaskAdjustments(1: TaskAdjustment req)
        }
      `,
    },
    ["@test/domain-proto", "@test/fistful-proto"],
  );

  // pkgC2: repairer-proto (direct base + domain from pkgA, withdrawal_status from pkgB)
  const repairer = await publishLocalPackage(
    dir,
    "@test/repairer-proto",
    {
      "repairer.thrift": `
        include "base.thrift"
        include "domain.thrift"
        include "proto/withdrawal_status.thrift"
        struct RepairRequest {
          1: required base.Rational directShare
          2: required domain.Payment payment
          3: required withdrawal_status.Status status
        }
        service Repairer {
          RepairRequest repair(1: RepairRequest req)
        }
      `,
    },
    ["@test/domain-proto", "@test/fistful-proto"],
  );

  // pkgD: 3-level consumer depending on @test/bulkoped-proto AND defining its own local base.thrift
  const app = await publishLocalPackage(
    dir,
    "@test/app-proto",
    {
      "base.thrift": `
        struct AppMarker { 1: required bool ok }
      `,
      "app.thrift": `
        include "base.thrift"
        include "bulkoped.thrift"
        struct AppCall {
          1: required base.AppMarker marker
          2: required bulkoped.TaskAdjustment task
        }
        service AppService {
          AppCall submit(1: AppCall input)
        }
      `,
    },
    ["@test/bulkoped-proto"],
  );

  // Strict declaration check without skipLibCheck on all generated packages
  const tsc = path.resolve(import.meta.dirname, "../node_modules/.bin/tsc");
  for (const gen of [bulkoped.generatedDir, repairer.generatedDir, app.generatedDir]) {
    await execute(tsc, [
      "-p",
      path.join(gen, "tsconfig.json"),
      "--noEmit",
      "--skipLibCheck",
      "false",
    ]);
  }

  // Verify standalone metadata.json files retain all distinct `base` modules
  const bulkopedJson = JSON.parse(
    await readFile(path.join(bulkoped.generatedDir, "metadata.json"), "utf8"),
  ) as { name: string }[];
  expect(bulkopedJson.filter((m) => m.name === "base")).toHaveLength(2);
  const repairerJson = JSON.parse(
    await readFile(path.join(repairer.generatedDir, "metadata.json"), "utf8"),
  ) as { name: string }[];
  expect(repairerJson.filter((m) => m.name === "base")).toHaveLength(2);
  const appJson = JSON.parse(
    await readFile(path.join(app.generatedDir, "metadata.json"), "utf8"),
  ) as { name: string }[];
  expect(appJson.filter((m) => m.name === "base")).toHaveLength(3);

  // Execute real generated clients in a separate Node process for bulkoped, repairer, and 3-level app
  await writeFile(
    path.join(dir, "verify.mjs"),
    `
    import assert from "node:assert/strict";
    import { readFile } from "node:fs/promises";
    import {
      BinaryReader,
      BinaryWriter,
      MessageType,
      MetadataIndex,
      createMetadataClient,
    } from "@vality/tsthrift";
    import { createBulkoped, loadThriftMetadata as loadBulkoped } from "@test/bulkoped-proto/bulkoped";
    import { THRIFT_NAMESPACES as BULK_NS, loadThriftMetadataByNamespaces as loadBulkRoot } from "@test/bulkoped-proto";
    import { createRepairer, loadThriftMetadata as loadRepairer } from "@test/repairer-proto/repairer";
    import { createAppService, loadThriftMetadata as loadApp } from "@test/app-proto/app";

    // Echo transport that decodes raw field 1 struct bytes and reflects them as field 0 reply struct.
    function createEchoTransport(expectedMethod) {
      return async (bytes) => {
        const reader = new BinaryReader(bytes);
        const header = reader.readMessageBegin();
        assert.equal(header.name, expectedMethod);
        const field = reader.readFieldBegin();
        assert.equal(field.id, 1);
        assert.equal(field.type, 12);
        // Re-encode the exact struct body by slicing the wire bytes before trailing stops.
        const start = reader.offset;
        reader.skip(12);
        const structBytes = bytes.subarray(start, reader.offset);
        assert.equal(reader.readFieldBegin().type, 0);
        reader.assertDone();
        const writer = new BinaryWriter();
        writer.writeMessageBegin(header.name, MessageType.Reply, header.sequenceId);
        writer.writeFieldBegin(12, 0);
        const head = writer.finish();
        const combined = new Uint8Array(head.length + structBytes.length + 1);
        combined.set(head, 0);
        combined.set(structBytes, head.length);
        combined[head.length + structBytes.length] = 0; // final STOP for reply wrapper
        return combined;
      };
    }

    const taskPayload = {
      payment: {
        share: { p: 3n, q: 10n },
        content: { a: "domain-text" },
        box: { item: { a: "boxed-domain" } },
      },
      status: {
        failure: { code: "timeout" },
        content: { b: 123 },
        box: { item: { b: 456 } },
      },
    };

    // Verify pkgA and pkgB metadata modules carry no scope fields (same format as already-published packages)
    const domainBaseMeta = (await import("@test/domain-proto/base/metadata"));
    const domainMetaList = await domainBaseMeta.loadThriftMetadata();
    assert.equal(domainMetaList[0].scope, undefined);
    assert.equal(domainMetaList[0].includeScopes, undefined);

    // 1. Bulkoped via generated modular loader
    const bulkClient = createBulkoped({
      endpoint: "unused",
      transport: createEchoTransport("createTaskAdjustments"),
    });
    assert.deepEqual(await bulkClient.createTaskAdjustments(taskPayload), taskPayload);

    // Verify inherited method from domain.DomainSrv -> base.BaseSrv resolves domain's scoped base & exception
    const inheritedClient = createBulkoped({
      endpoint: "unused",
      transport: async (bytes) => {
        const reader = new BinaryReader(bytes);
        const header = reader.readMessageBegin();
        assert.equal(header.name, "checkDomain");
        const writer = new BinaryWriter();
        writer.writeMessageBegin(header.name, MessageType.Reply, header.sequenceId);
        writer.writeFieldBegin(12, 0);
        writer.writeFieldStop();
        writer.writeFieldStop();
        return writer.finish();
      },
    });
    assert.deepEqual(await inheritedClient.checkDomain({ p: 1n, q: 2n }), { a: "domain-base" });

    // Also test root loader across all THRIFT_NAMESPACES
    const allBulkMeta = await loadBulkRoot(BULK_NS);
    assert.equal(allBulkMeta.filter((m) => m.name === "base").length, 2);
    const bulkFromRoot = await createMetadataClient({
      metadata: allBulkMeta,
      namespace: "bulkoped",
      serviceName: "Bulkoped",
      endpoint: "unused",
      transport: createEchoTransport("createTaskAdjustments"),
    });
    assert.deepEqual(await bulkFromRoot.createTaskAdjustments(taskPayload), taskPayload);

    // 2. Repairer via generated modular loader (direct base + domain + withdrawal_status)
    const repairPayload = {
      directShare: { p: 7n, q: 8n },
      ...taskPayload,
    };
    const repairClient = createRepairer({
      endpoint: "unused",
      transport: createEchoTransport("repair"),
    });
    assert.deepEqual(await repairClient.repair(repairPayload), repairPayload);
    const repairMeta = await loadRepairer();
    const repairIndex = new MetadataIndex(repairMeta);
    assert.ok(repairIndex.getMetadata("base")?.ast.struct?.Rational);

    // 3. 3-level App (pkgD -> pkgC -> pkgA + pkgB, plus pkgD's local base)
    const appPayload = {
      marker: { ok: true },
      task: taskPayload,
    };
    const appClient = createAppService({
      endpoint: "unused",
      transport: createEchoTransport("submit"),
    });
    assert.deepEqual(await appClient.submit(appPayload), appPayload);
    assert.equal((await loadApp()).filter((m) => m.name === "base").length, 3);

    // 4. Verify standalone metadata.json works identically with createMetadataClient
    const appJson = JSON.parse(await readFile(${JSON.stringify(path.join(app.generatedDir, "metadata.json"))}, "utf8"));
    const appJsonClient = await createMetadataClient({
      metadata: appJson,
      namespace: "app",
      serviceName: "AppService",
      endpoint: "unused",
      transport: createEchoTransport("submit"),
    });
    assert.deepEqual(await appJsonClient.submit(appPayload), appPayload);
  `,
  );
  await execute(process.execPath, [path.join(dir, "verify.mjs")]);
});
