import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { getServers, promises, setServers } from "dns";
import { resolveMxRoute } from "../../src/modules/emails/services/mx-route.ts";
import {
  aRecord,
  buildResponse,
  mxRecord,
  startFakeDns,
  TYPE_A,
  TYPE_MX,
  type FakeDnsServer,
} from "../fake-dns.ts";

/**
 * The MX route over the runtime's own resolver (#583), asked against a fake
 * DNS server on 127.0.0.1. `mx-route.test.ts` stubs the lookups, so it
 * cannot see a Bun upgrade that reports an answer with another code (1.5
 * brought `EBADNAME`, which turned a permanent failure into 48 h of
 * retries). The lookups come from `dns`, not `dns/promises`, which other
 * unit files mock for the whole process.
 */

const MX_ANSWERS = [mxRecord(20, "mx2.example.test"), mxRecord(10, "mx1.example.test")];

let dns: FakeDnsServer;
let systemServers: string[];

/** The first label of a name decides its answer; any other name does not exist. */
beforeAll(async () => {
  dns = await startFakeDns((query) => {
    const isMx = query.qtype === TYPE_MX;
    const address = query.qtype === TYPE_A ? { answers: [aRecord("203.0.113.10")] } : {};
    switch (query.name.split(".")[0]) {
      case "good":
        return [buildResponse(query, isMx ? { answers: MX_ANSWERS } : address)];
      case "truncated":
        return [
          buildResponse(
            query,
            query.transport === "udp" ? { tc: true } : { answers: MX_ANSWERS },
          ),
        ];
      case "address-only":
        return [buildResponse(query, address)];
      case "empty":
        return [buildResponse(query)];
      case "servfail":
        return [buildResponse(query, { rcode: 2 })];
      case "refused":
        return [buildResponse(query, { rcode: 5 })];
      case "half":
        return [buildResponse(query, isMx ? {} : { rcode: 2 })];
      default:
        return [buildResponse(query, { rcode: 3 })];
    }
  });
  systemServers = getServers();
  setServers([dns.server]);
});

afterAll(() => {
  setServers(systemServers);
  dns.stop();
});

const route = (domain: string): ReturnType<typeof resolveMxRoute> =>
  resolveMxRoute(domain, {
    resolveMx: (name) => promises.resolveMx(name),
    resolve4: (name) => promises.resolve4(name),
    resolve6: (name) => promises.resolve6(name),
    lookup: () => Promise.reject(new Error("the route never looks up a host")),
    smtpPort: () => 25,
    timeoutMs: 5_000,
    random: () => 0,
  });

describe("resolveMxRoute over the runtime's resolver", () => {
  test.each(["good", "truncated"])("%s: the MX hosts, by preference", async (label) => {
    expect(await route(`${label}.example.test`)).toEqual({
      kind: "hosts",
      hosts: ["mx1.example.test", "mx2.example.test"],
      implicit: false,
    });
  });

  test("no MX record but an address: the implicit MX", async () => {
    expect(await route("address-only.example.test")).toEqual({
      kind: "hosts",
      hosts: ["address-only.example.test"],
      implicit: true,
    });
  });

  test.each([
    ["a name that does not exist", "nowhere.example.test"],
    ["a label over 63 characters", `${"a".repeat(64)}.example.test`],
    ["a name over 253 characters", `${"a.".repeat(125)}test`],
    ["an empty label", "a..example.test"],
  ])("%s fails at once: the domain does not exist", async (_case, domain) => {
    expect(await route(domain)).toEqual({
      kind: "failed",
      error: `${domain}: domain does not exist`,
    });
  });

  test("a name without any record fails at once", async () => {
    expect((await route("empty.example.test")).kind).toBe("failed");
  });

  test.each(["servfail", "refused", "half"])("%s is temporary: retry", async (label) => {
    expect((await route(`${label}.example.test`)).kind).toBe("retry");
  });
});
