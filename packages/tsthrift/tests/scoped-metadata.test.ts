import { describe, expect, test } from "vite-plus/test";
import {
  BinaryReader,
  BinaryWriter,
  MessageType,
  MetadataIndex,
  createMetadataClient,
  createMetadataLoader,
  createNamespaceLoader,
  mergeMetadataGroups,
} from "../src/index.ts";
import type { Metadata } from "../src/index.ts";
import { MetadataCodecs } from "../src/metadata/codecs.ts";

/** Simulates already-published `@vality/domain-proto` metadata (no scope/includeScopes fields). */
function createDomainProtoFixture() {
  const base: Metadata = {
    metadataVersion: 1,
    path: "base.thrift",
    name: "base",
    ast: {
      const: {
        DEFAULT_TAG: { type: "string", value: "damsel-default" },
      },
      enum: {
        Kind: {
          items: [
            { name: "FIRST", value: 10 },
            { name: "SECOND", value: 20 },
          ],
        },
      },
      struct: {
        Rational: [
          { id: 1, name: "p", type: "i64", option: "required" },
          { id: 2, name: "q", type: "i64", option: "required" },
        ],
        Shared: [
          {
            id: 1,
            name: "a",
            type: "string",
            defaultValue: { "=": ["DEFAULT_TAG"] },
          },
          {
            id: 2,
            name: "kind",
            type: "Kind",
            defaultValue: { "=": ["Kind", "FIRST"] },
          },
        ],
      },
      exception: {
        InvalidRequest: [{ id: 1, name: "errors", type: { name: "list", valueType: "string" } }],
      },
      service: {
        BaseService: {
          functions: {
            pingDomainBase: {
              name: "pingDomainBase",
              type: "Shared",
              args: [{ id: 1, name: "input", type: "Rational" }],
              throws: [{ id: 1, name: "invalid", type: "InvalidRequest" }],
              oneway: false,
            },
          },
        },
      },
    },
  };

  // Identical AST shape to fistful's msgpack, but wraps domain's `base.Shared`.
  const msgpack: Metadata = {
    metadataVersion: 1,
    path: "msgpack.thrift",
    name: "msgpack",
    ast: {
      include: { base: { path: "base.thrift" } },
      struct: {
        Envelope: [{ id: 1, name: "payload", type: "base.Shared", option: "required" }],
      },
    },
  };

  const domain: Metadata = {
    metadataVersion: 1,
    path: "domain.thrift",
    name: "domain",
    ast: {
      include: {
        base: { path: "base.thrift" },
        msgpack: { path: "msgpack.thrift" },
      },
      typedef: {
        Rational: { type: "base.Rational" },
        Shared: { type: "base.Shared" },
        Envelope: { type: "msgpack.Envelope" },
      },
      struct: {
        Payment: [
          { id: 1, name: "share", type: "base.Rational", option: "required" },
          { id: 2, name: "shared", type: "base.Shared" },
          { id: 3, name: "wrapped", type: "msgpack.Envelope" },
          {
            id: 4,
            name: "tag",
            type: "string",
            defaultValue: { "=": ["base", "DEFAULT_TAG"] },
          },
          {
            id: 5,
            name: "kind",
            type: "base.Kind",
            defaultValue: { "=": ["base", "Kind", "SECOND"] },
          },
        ],
      },
      service: {
        DomainService: {
          extends: "base.BaseService",
          functions: {},
        },
      },
    },
  };

  const paymentProcessing: Metadata = {
    metadataVersion: 1,
    path: "payment_processing.thrift",
    name: "payment_processing",
    ast: {
      include: {
        base: { path: "base.thrift" },
        domain: { path: "domain.thrift" },
      },
      struct: {
        Invoice: [{ id: 1, name: "payment", type: "domain.Payment", option: "required" }],
      },
    },
  };

  const loadBase = createNamespaceLoader({ base: async () => base });
  const loadDomain = createNamespaceLoader({
    domain: async () => domain,
    base: async () => base,
    msgpack: async () => msgpack,
  });
  const loadPaymentProcessing = createNamespaceLoader({
    payment_processing: async () => paymentProcessing,
    domain: async () => domain,
    base: async () => base,
    msgpack: async () => msgpack,
  });

  return { base, msgpack, domain, paymentProcessing, loadBase, loadDomain, loadPaymentProcessing };
}

/** Simulates already-published `@vality/fistful-proto` metadata (no scope/includeScopes fields). */
function createFistfulProtoFixture() {
  const base: Metadata = {
    metadataVersion: 1,
    path: "base.thrift",
    name: "base",
    ast: {
      const: {
        DEFAULT_TAG: { type: "i32", value: 777 },
      },
      enum: {
        Kind: {
          items: [
            { name: "FIRST", value: 100 },
            { name: "SECOND", value: 200 },
          ],
        },
      },
      struct: {
        Failure: [{ id: 1, name: "code", type: "string", option: "required" }],
        Shared: [
          {
            id: 1,
            name: "b",
            type: "i32",
            defaultValue: { "=": ["DEFAULT_TAG"] },
          },
          {
            id: 2,
            name: "kind",
            type: "Kind",
            defaultValue: { "=": ["Kind", "FIRST"] },
          },
        ],
      },
      exception: {
        InvalidRequest: [{ id: 1, name: "reason", type: "string" }],
      },
      service: {
        BaseService: {
          functions: {
            pingFistfulBase: {
              name: "pingFistfulBase",
              type: "Shared",
              args: [{ id: 1, name: "failure", type: "Failure" }],
              throws: [{ id: 1, name: "invalid", type: "InvalidRequest" }],
              oneway: false,
            },
          },
        },
      },
    },
  };

  // Identical AST to domain's msgpack, but transitively depends on fistful's `base`.
  const msgpack: Metadata = {
    metadataVersion: 1,
    path: "msgpack.thrift",
    name: "msgpack",
    ast: {
      include: { base: { path: "base.thrift" } },
      struct: {
        Envelope: [{ id: 1, name: "payload", type: "base.Shared", option: "required" }],
      },
    },
  };

  const withdrawalStatus: Metadata = {
    metadataVersion: 1,
    path: "proto/withdrawal_status.thrift",
    name: "withdrawal_status",
    ast: {
      include: {
        base: { path: "base.thrift" },
        msgpack: { path: "msgpack.thrift" },
      },
      typedef: {
        Failure: { type: "base.Failure" },
        Shared: { type: "base.Shared" },
        Envelope: { type: "msgpack.Envelope" },
      },
      struct: {
        Status: [
          { id: 1, name: "failure", type: "base.Failure", option: "required" },
          { id: 2, name: "shared", type: "base.Shared" },
          { id: 3, name: "wrapped", type: "msgpack.Envelope" },
          {
            id: 4,
            name: "code",
            type: "i32",
            defaultValue: { "=": ["base", "DEFAULT_TAG"] },
          },
          {
            id: 5,
            name: "kind",
            type: "base.Kind",
            defaultValue: { "=": ["base", "Kind", "SECOND"] },
          },
        ],
      },
      service: {
        StatusService: {
          extends: "base.BaseService",
          functions: {},
        },
      },
    },
  };

  const loadWithdrawalStatus = createNamespaceLoader({
    withdrawal_status: async () => withdrawalStatus,
    base: async () => base,
    msgpack: async () => msgpack,
  });

  return { base, msgpack, withdrawalStatus, loadWithdrawalStatus };
}

function createBulkopedMetadata(): Metadata {
  return {
    metadataVersion: 1,
    path: "bulkoped.thrift",
    name: "bulkoped",
    ast: {
      include: {
        domain: { path: "domain.thrift" },
        withdrawal_status: { path: "proto/withdrawal_status.thrift" },
      },
      struct: {
        Request: [
          { id: 1, name: "payment", type: "domain.Payment", option: "required" },
          { id: 2, name: "status", type: "withdrawal_status.Status", option: "required" },
        ],
      },
      service: {
        Bulkoped: {
          extends: "domain.DomainService",
          functions: {
            adjust: {
              name: "adjust",
              type: "Request",
              args: [{ id: 1, name: "req", type: "Request" }],
              throws: [],
              oneway: false,
            },
          },
        },
      },
    },
  };
}

describe("scoped transitive metadata isolation", () => {
  test("bulkoped case: isolates colliding transitive base/msgpack modules from legacy unscoped packages", async () => {
    const domainPkg = createDomainProtoFixture();
    const fistfulPkg = createFistfulProtoFixture();
    const bulkoped = createBulkopedMetadata();

    const loadBulkoped = createNamespaceLoader({
      bulkoped: async () => bulkoped,
      domain: async () => ({ loadThriftMetadata: domainPkg.loadDomain }),
      withdrawal_status: async () => ({ loadThriftMetadata: fistfulPkg.loadWithdrawalStatus }),
    });

    const loaded = await loadBulkoped();

    // Source metadata objects must remain untouched.
    expect(domainPkg.base.scope).toBeUndefined();
    expect(fistfulPkg.base.scope).toBeUndefined();
    expect(domainPkg.domain.includeScopes).toBeUndefined();
    expect(fistfulPkg.withdrawalStatus.includeScopes).toBeUndefined();

    // Both base modules and both msgpack modules survive with distinct scopes.
    const bases = loaded.filter((m) => m.name === "base");
    expect(bases).toHaveLength(2);
    expect(new Set(bases.map((m) => m.scope)).size).toBe(2);
    const msgpacks = loaded.filter((m) => m.name === "msgpack");
    expect(msgpacks).toHaveLength(2);
    expect(new Set(msgpacks.map((m) => m.scope)).size).toBe(2);

    // Survives structuredClone and JSON round-trip.
    const cloned = JSON.parse(JSON.stringify(loaded)) as Metadata[];
    const index = new MetadataIndex(structuredClone(cloned));
    expect(index.getMetadata("bulkoped")?.name).toBe("bulkoped");
    expect(index.getMetadata("domain")?.name).toBe("domain");
    expect(index.getMetadata("withdrawal_status")?.name).toBe("withdrawal_status");

    // Full encode/decode round-trip verifying both `base.Shared` codecs stay isolated in MetadataCodecs.
    const reqPayload = {
      payment: {
        share: { p: 3n, q: 100n },
        shared: { a: "from-domain", kind: 10 },
        wrapped: { payload: { a: "wrapped-domain", kind: 10 } },
      },
      status: {
        failure: { code: "insufficient_funds" },
        shared: { b: 42, kind: 100 },
        wrapped: { payload: { b: 99, kind: 100 } },
      },
    };

    const codecs = new MetadataCodecs(index, "bigint");
    const requestCodec = codecs.type("Request", "bulkoped");

    const client = await createMetadataClient<{
      adjust(req: typeof reqPayload): Promise<Record<string, unknown>>;
      pingDomainBase(input: { p: bigint; q: bigint }): Promise<Record<string, unknown>>;
    }>({
      metadata: loadBulkoped,
      namespace: "bulkoped",
      serviceName: "Bulkoped",
      endpoint: "unused",
      transport: async (bytes) => {
        const reader = new BinaryReader(bytes);
        const header = reader.readMessageBegin();
        if (header.name === "adjust") {
          const argField = reader.readFieldBegin();
          expect(argField.id).toBe(1);
          const decodedReq = requestCodec.read(reader);
          expect(reader.readFieldBegin().type).toBe(0);
          reader.assertDone();
          // Verify defaults evaluated in each module's own scoped base.
          expect(decodedReq).toEqual({
            payment: {
              ...reqPayload.payment,
              tag: "damsel-default",
              kind: 20,
            },
            status: {
              ...reqPayload.status,
              code: 777,
              kind: 200,
            },
          });
          const writer = new BinaryWriter();
          writer.writeMessageBegin(header.name, MessageType.Reply, header.sequenceId);
          writer.writeFieldBegin(12, 0);
          requestCodec.write(writer, decodedReq);
          writer.writeFieldStop();
          return writer.finish();
        }
        // Inherited method `pingDomainBase` from `domain.DomainService -> base.BaseService`
        expect(header.name).toBe("pingDomainBase");
        const writer = new BinaryWriter();
        writer.writeMessageBegin(header.name, MessageType.Reply, header.sequenceId);
        // Reply with empty struct so defaults from domain's `base.Shared` populate.
        writer.writeFieldBegin(12, 0);
        writer.writeFieldStop();
        writer.writeFieldStop();
        return writer.finish();
      },
    });

    const response = await client.adjust(reqPayload);
    expect(response).toEqual({
      payment: {
        ...reqPayload.payment,
        tag: "damsel-default",
        kind: 20,
      },
      status: {
        ...reqPayload.status,
        code: 777,
        kind: 200,
      },
    });

    // Inherited method resolves types and defaults in domain's scoped `base`.
    const pingResult = await client.pingDomainBase({ p: 1n, q: 2n });
    expect(pingResult).toEqual({ a: "damsel-default", kind: 10 });

    // `MetadataIndex.getMethod` resolves inherited methods into the defining scoped module.
    const inheritedMethod = index.getMethod("bulkoped", "Bulkoped", "pingDomainBase");
    expect(inheritedMethod?.namespace).toBe("base");
    expect(inheritedMethod?.scope).toBeDefined();
    expect(inheritedMethod?.method.name).toBe("pingDomainBase");
  });

  test("declared exceptions from scoped base modules retain qualified module.Exception error types", async () => {
    const domainPkg = createDomainProtoFixture();
    const fistfulPkg = createFistfulProtoFixture();

    const loadAll = createMetadataLoader({
      domain: async () => ({ loadThriftMetadata: domainPkg.loadDomain }),
      withdrawal_status: async () => ({ loadThriftMetadata: fistfulPkg.loadWithdrawalStatus }),
    });
    const metadata = await loadAll(["domain", "withdrawal_status"]);
    const index = new MetadataIndex(metadata);

    const domainClient = await createMetadataClient<{
      pingDomainBase(input: { p: bigint; q: bigint }): Promise<unknown>;
    }>({
      index,
      namespace: "domain",
      serviceName: "DomainService",
      endpoint: "unused",
      transport: async () => {
        const writer = new BinaryWriter();
        writer.writeMessageBegin("pingDomainBase", MessageType.Reply, 1);
        writer.writeFieldBegin(12, 1);
        writer.writeFieldBegin(15, 1);
        writer.writeCollectionBegin(11, 1);
        writer.writeString("bad rational");
        writer.writeFieldStop();
        writer.writeFieldStop();
        return writer.finish();
      },
    });

    const fistfulClient = await createMetadataClient<{
      pingFistfulBase(failure: { code: string }): Promise<unknown>;
    }>({
      index,
      namespace: "withdrawal_status",
      serviceName: "StatusService",
      endpoint: "unused",
      transport: async () => {
        const writer = new BinaryWriter();
        writer.writeMessageBegin("pingFistfulBase", MessageType.Reply, 1);
        writer.writeFieldBegin(12, 1);
        writer.writeFieldBegin(11, 1);
        writer.writeString("bad status");
        writer.writeFieldStop();
        writer.writeFieldStop();
        return writer.finish();
      },
    });

    await expect(domainClient.pingDomainBase({ p: 1n, q: 2n })).rejects.toMatchObject({
      type: "base.InvalidRequest",
      data: { errors: ["bad rational"] },
    });
    await expect(fistfulClient.pingFistfulBase({ code: "err" })).rejects.toMatchObject({
      type: "base.InvalidRequest",
      data: { reason: "bad status" },
    });
  });

  test.each([
    ["repairer", "base", "domain", "withdrawal_status"],
    ["repairer", "withdrawal_status", "base", "domain"],
    ["repairer", "domain", "base", "withdrawal_status"],
    ["withdrawal_status", "domain", "repairer", "base"],
  ] as const)(
    "repairer case: direct base + domain from pkgA and withdrawal_status from pkgB regardless of key order (%s, %s, %s, %s)",
    async (k1, k2, k3, k4) => {
      const domainPkg = createDomainProtoFixture();
      const fistfulPkg = createFistfulProtoFixture();
      const repairer: Metadata = {
        metadataVersion: 1,
        path: "repairer.thrift",
        name: "repairer",
        ast: {
          include: {
            base: { path: "base.thrift" },
            domain: { path: "domain.thrift" },
            withdrawal_status: { path: "proto/withdrawal_status.thrift" },
          },
          struct: {
            Repair: [
              { id: 1, name: "directRational", type: "base.Rational", option: "required" },
              { id: 2, name: "payment", type: "domain.Payment", option: "required" },
              { id: 3, name: "status", type: "withdrawal_status.Status", option: "required" },
            ],
          },
        },
      };

      const entryMap = {
        repairer: async () => repairer,
        base: async () => ({ loadThriftMetadata: domainPkg.loadBase }),
        domain: async () => ({ loadThriftMetadata: domainPkg.loadDomain }),
        withdrawal_status: async () => ({ loadThriftMetadata: fistfulPkg.loadWithdrawalStatus }),
      };
      const ordered = Object.fromEntries(
        [k1, k2, k3, k4].map((key) => [key, entryMap[key]]),
      ) as typeof entryMap;

      const load = createNamespaceLoader(ordered);
      const metadata = await load();
      const index = new MetadataIndex(metadata);

      // Root `base` must be domain's `base`, not duplicated and not overwritten by fistful's `base`.
      expect(index.getMetadata("base")?.ast.struct?.Rational).toBeDefined();
      expect(index.getMetadata("base")?.ast.struct?.Failure).toBeUndefined();
      expect(metadata.filter((m) => m.name === "base")).toHaveLength(2);

      // `repairer` and `domain` resolve `base.*` to domain's `base`; `withdrawal_status` resolves to fistful's `base`.
      expect(index.resolveType("base.Rational", "repairer")).toMatchObject({
        kind: "struct",
        namespace: "base",
        name: "Rational",
      });
      expect(index.resolveType("base.Rational", "domain")).toMatchObject({
        kind: "struct",
        namespace: "base",
        name: "Rational",
      });
      expect(index.resolveType("base.Failure", "withdrawal_status")).toMatchObject({
        kind: "struct",
        namespace: "base",
        name: "Failure",
      });

      const codec = new MetadataCodecs(index, "bigint").type("Repair", "repairer");
      const value = {
        directRational: { p: 1n, q: 4n },
        payment: {
          share: { p: 2n, q: 5n },
          shared: { a: "ok", kind: 10 },
          wrapped: { payload: { a: "w", kind: 10 } },
          tag: "damsel-default",
          kind: 20,
        },
        status: {
          failure: { code: "boom" },
          shared: { b: 9, kind: 100 },
          wrapped: { payload: { b: 8, kind: 100 } },
          code: 777,
          kind: 200,
        },
      };
      const writer = new BinaryWriter();
      codec.write(writer, value);
      expect(codec.read(new BinaryReader(writer.finish()))).toEqual(value);
    },
  );

  test("deduplicates shared modules from the same package while isolating conflicting ones", async () => {
    const domainPkg = createDomainProtoFixture();
    const fistfulPkg = createFistfulProtoFixture();
    const load = createMetadataLoader({
      domain: async () => ({ loadThriftMetadata: domainPkg.loadDomain }),
      payment_processing: async () => ({
        loadThriftMetadata: domainPkg.loadPaymentProcessing,
      }),
      withdrawal_status: async () => ({ loadThriftMetadata: fistfulPkg.loadWithdrawalStatus }),
    });

    const metadata = await load(["domain", "payment_processing", "withdrawal_status"]);
    // Only 2 `base` modules (domain's shared once + fistful's), not 3!
    expect(metadata.filter((m) => m.name === "base")).toHaveLength(2);
    expect(metadata.filter((m) => m.name === "msgpack")).toHaveLength(2);
    expect(metadata.filter((m) => m.name === "domain")).toHaveLength(1);
    const index = new MetadataIndex(metadata);
    expect(index.resolveType("base.Rational", "payment_processing").kind).toBe("struct");
    expect(index.resolveType("base.Failure", "withdrawal_status").kind).toBe("struct");
  });

  test("nested 3-level composition preserves existing pkgC scopes and isolates pkgD's own base", async () => {
    const domainPkg = createDomainProtoFixture();
    const fistfulPkg = createFistfulProtoFixture();
    const bulkoped = createBulkopedMetadata();

    const loadBulkoped = createNamespaceLoader({
      bulkoped: async () => bulkoped,
      domain: async () => ({ loadThriftMetadata: domainPkg.loadDomain }),
      withdrawal_status: async () => ({ loadThriftMetadata: fistfulPkg.loadWithdrawalStatus }),
    });

    const pkgCMetadata = await loadBulkoped();
    const pkgCScopes = new Set(pkgCMetadata.filter((m) => m.name === "base").map((m) => m.scope));

    const localBase: Metadata = {
      metadataVersion: 1,
      path: "base.thrift",
      name: "base",
      ast: {
        struct: {
          LocalInfo: [{ id: 1, name: "flag", type: "bool", option: "required" }],
          Shared: [{ id: 1, name: "c", type: "bool", option: "required" }],
        },
      },
    };
    const app: Metadata = {
      metadataVersion: 1,
      path: "app.thrift",
      name: "app",
      ast: {
        include: {
          base: { path: "base.thrift" },
          bulkoped: { path: "bulkoped.thrift" },
        },
        struct: {
          AppRequest: [
            { id: 1, name: "local", type: "base.LocalInfo", option: "required" },
            { id: 2, name: "localShared", type: "base.Shared", option: "required" },
            { id: 3, name: "bulk", type: "bulkoped.Request", option: "required" },
          ],
        },
      },
    };

    const loadApp = createNamespaceLoader({
      app: async () => app,
      base: async () => localBase,
      bulkoped: async () => ({ loadThriftMetadata: loadBulkoped }),
    });

    const pkgDMetadata = await loadApp();
    // Three distinct `base` modules: pkgD root + pkgA + pkgB.
    expect(pkgDMetadata.filter((m) => m.name === "base")).toHaveLength(3);
    // Pre-existing pkgC scopes are preserved without being overwritten.
    for (const scope of pkgCScopes) {
      expect(pkgDMetadata.some((m) => m.name === "base" && m.scope === scope)).toBe(true);
    }

    const index = new MetadataIndex(pkgDMetadata);
    expect(index.getMetadata("base")?.ast.struct?.LocalInfo).toBeDefined();
    const codec = new MetadataCodecs(index, "bigint").type("AppRequest", "app");
    const payload = {
      local: { flag: true },
      localShared: { c: false },
      bulk: {
        payment: {
          share: { p: 1n, q: 2n },
          shared: { a: "domain", kind: 10 },
          wrapped: { payload: { a: "w", kind: 10 } },
          tag: "damsel-default",
          kind: 20,
        },
        status: {
          failure: { code: "fail" },
          shared: { b: 5, kind: 100 },
          wrapped: { payload: { b: 6, kind: 100 } },
          code: 777,
          kind: 200,
        },
      },
    };
    const writer = new BinaryWriter();
    codec.write(writer, payload);
    expect(codec.read(new BinaryReader(writer.finish()))).toEqual(payload);
  });

  test('rewires root-targeted includeScopes (`""`) when nesting repairer alongside pkgD\'s local base', async () => {
    const domainPkg = createDomainProtoFixture();
    const fistfulPkg = createFistfulProtoFixture();
    const repairer: Metadata = {
      metadataVersion: 1,
      path: "repairer.thrift",
      name: "repairer",
      ast: {
        include: {
          base: { path: "base.thrift" },
          domain: { path: "domain.thrift" },
          withdrawal_status: { path: "proto/withdrawal_status.thrift" },
        },
        struct: {
          Repair: [
            { id: 1, name: "directRational", type: "base.Rational", option: "required" },
            { id: 2, name: "payment", type: "domain.Payment", option: "required" },
            { id: 3, name: "status", type: "withdrawal_status.Status", option: "required" },
          ],
        },
      },
    };

    const loadRepairer = createNamespaceLoader({
      repairer: async () => repairer,
      base: async () => ({ loadThriftMetadata: domainPkg.loadBase }),
      domain: async () => ({ loadThriftMetadata: domainPkg.loadDomain }),
      withdrawal_status: async () => ({ loadThriftMetadata: fistfulPkg.loadWithdrawalStatus }),
    });

    // Confirm repairer's domain msgpack initially points back to root scope `""` for `base`.
    const repairerMeta = await loadRepairer();
    const repairerDomainMsgpack = repairerMeta.find(
      (m) => m.name === "msgpack" && m.scope === "domain",
    );
    expect(repairerDomainMsgpack?.includeScopes).toEqual({ base: "" });

    // Now pkgD imports repairer AND declares its own local `base.thrift`.
    const localBase: Metadata = {
      metadataVersion: 1,
      path: "base.thrift",
      name: "base",
      ast: {
        struct: { LocalOnly: [{ id: 1, name: "flag", type: "bool", option: "required" }] },
      },
    };
    const app: Metadata = {
      metadataVersion: 1,
      path: "app.thrift",
      name: "app",
      ast: {
        include: {
          base: { path: "base.thrift" },
          repairer: { path: "repairer.thrift" },
        },
        struct: {
          Wrapper: [
            { id: 1, name: "local", type: "base.LocalOnly", option: "required" },
            { id: 2, name: "repair", type: "repairer.Repair", option: "required" },
          ],
        },
      },
    };

    const loadApp = createNamespaceLoader({
      app: async () => app,
      base: async () => localBase,
      repairer: async () => ({ loadThriftMetadata: loadRepairer }),
    });

    const appMeta = await loadApp();
    expect(appMeta.filter((m) => m.name === "base")).toHaveLength(3);
    // `domain`'s msgpack must be rewired from `""` to repairer's moved `damsel/base` scope.
    const movedDomainBase = appMeta.find((m) => m.name === "base" && m.ast.struct?.Rational);
    expect(movedDomainBase?.scope).toBe("repairer");
    const rewiredMsgpack = appMeta.find((m) => m.name === "msgpack" && m.scope === "domain");
    expect(rewiredMsgpack?.includeScopes).toEqual({ base: "repairer" });

    const index = new MetadataIndex(appMeta);
    expect(index.getMetadata("base")?.ast.struct?.LocalOnly).toBeDefined();
    const codec = new MetadataCodecs(index, "bigint").type("Wrapper", "app");
    const value = {
      local: { flag: true },
      repair: {
        directRational: { p: 1n, q: 2n },
        payment: {
          share: { p: 3n, q: 4n },
          shared: { a: "ok", kind: 10 },
          wrapped: { payload: { a: "via-rewired-msgpack", kind: 10 } },
          tag: "damsel-default",
          kind: 20,
        },
        status: {
          failure: { code: "err" },
          shared: { b: 7, kind: 100 },
          wrapped: { payload: { b: 8, kind: 100 } },
          code: 777,
          kind: 200,
        },
      },
    };
    const writer = new BinaryWriter();
    codec.write(writer, value);
    expect(codec.read(new BinaryReader(writer.finish()))).toEqual(value);
  });

  test("disambiguates colliding pre-existing scope names across sibling nested closures", () => {
    const group1: Metadata[] = [
      {
        name: "svc1",
        path: "svc1.thrift",
        includeScopes: { base: "domain" },
        ast: {
          include: { base: { path: "base.thrift" } },
          struct: { One: [{ id: 1, name: "v", type: "base.Shared", option: "required" }] },
        },
      },
      {
        name: "base",
        path: "base.thrift",
        scope: "domain",
        ast: {
          struct: { Shared: [{ id: 1, name: "a", type: "string", option: "required" }] },
        },
      },
    ];
    const group2: Metadata[] = [
      {
        name: "svc2",
        path: "svc2.thrift",
        includeScopes: { base: "domain" },
        ast: {
          include: { base: { path: "base.thrift" } },
          struct: { Two: [{ id: 1, name: "v", type: "base.Shared", option: "required" }] },
        },
      },
      {
        name: "base",
        path: "base.thrift",
        scope: "domain",
        ast: {
          struct: { Shared: [{ id: 1, name: "b", type: "i32", option: "required" }] },
        },
      },
    ];

    const merged = mergeMetadataGroups([
      { entryName: "svc1", modules: group1 },
      { entryName: "svc2", modules: group2 },
    ]);
    const bases = merged.filter((m) => m.name === "base");
    expect(bases.map((m) => m.scope)).toEqual(["domain", "svc2/domain"]);

    const index = new MetadataIndex(merged);
    const codecs = new MetadataCodecs(index, "bigint");
    const c1 = codecs.type("One", "svc1");
    const c2 = codecs.type("Two", "svc2");

    const w1 = new BinaryWriter();
    c1.write(w1, { v: { a: "hello" } });
    expect(c1.read(new BinaryReader(w1.finish()))).toEqual({ v: { a: "hello" } });

    const w2 = new BinaryWriter();
    c2.write(w2, { v: { b: 42 } });
    expect(c2.read(new BinaryReader(w2.finish()))).toEqual({ v: { b: 42 } });
  });

  test("negative: rejects duplicate modules in the same scope and invalid scope metadata", () => {
    const baseA: Metadata = {
      name: "base",
      path: "base.thrift",
      ast: { struct: { A: [] } },
    };
    const baseB: Metadata = {
      name: "base",
      path: "other_base.thrift",
      ast: { struct: { B: [] } },
    };

    // Same root scope
    expect(() => new MetadataIndex([baseA, baseB])).toThrow("Duplicate metadata module");
    // Same named scope
    expect(
      () =>
        new MetadataIndex([
          { ...baseA, scope: "pkgA" },
          { ...baseB, scope: "pkgA" },
        ]),
    ).toThrow("Duplicate metadata module");
    // Same path in same named scope
    expect(
      () =>
        new MetadataIndex([
          { name: "first", path: "shared.thrift", scope: "pkgA", ast: {} },
          { name: "second", path: "shared.thrift", scope: "pkgA", ast: {} },
        ]),
    ).toThrow("Duplicate metadata module");
    // Distinct named scopes are accepted
    expect(
      () =>
        new MetadataIndex([
          { ...baseA, scope: "pkgA" },
          { ...baseB, scope: "pkgB" },
        ]),
    ).not.toThrow();

    // Boundary validation on scope and includeScopes
    expect(() => new MetadataIndex([{ ...baseA, scope: "" }])).toThrow("Invalid metadata scope");
    expect(() => new MetadataIndex([{ ...baseA, scope: 123 as unknown as string }])).toThrow(
      "Invalid metadata scope",
    );
    expect(
      () =>
        new MetadataIndex([{ ...baseA, includeScopes: [] as unknown as Record<string, string> }]),
    ).toThrow("Invalid metadata includeScopes");
    expect(
      () => new MetadataIndex([{ ...baseA, includeScopes: { a: 42 as unknown as string } }]),
    ).toThrow("Invalid metadata includeScopes");

    // Build validation covers scoped modules as well as root modules
    const scopedIndex = new MetadataIndex([
      {
        ...baseA,
        scope: "pkgA",
        build: { i64: "number", lowerCaseMethods: false, binary: "base64" },
      },
    ]);
    expect(() => scopedIndex.validateBuild("bigint", false, "base64")).toThrow(
      "Incompatible generated settings for base",
    );
  });

  test("negative: rejects conflicting duplicate modules returned inside a single loader group", async () => {
    const dupGroup: Metadata[] = [
      { name: "base", path: "base.thrift", ast: { struct: { A: [] } } },
      { name: "base", path: "base.thrift", ast: { struct: { B: [] } } },
    ];
    const otherGroup: Metadata[] = [{ name: "other", path: "other.thrift", ast: {} }];
    const load = createMetadataLoader({
      a: async () => dupGroup,
      b: async () => otherGroup,
    });
    await expect(load(["a", "b"])).rejects.toThrow("Duplicate metadata module");

    // Single-entry mergeMetadataGroups validates scope metadata consistently.
    expect(() =>
      mergeMetadataGroups([
        {
          entryName: "a",
          modules: [{ name: "a", path: "a.thrift", scope: "", ast: {} }],
        },
      ]),
    ).toThrow("Invalid metadata scope");
  });
});
