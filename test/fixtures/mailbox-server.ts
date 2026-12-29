/**
 * A stand-in for the management API of bunmail-mailbox (#574), on a real
 * port: the same paths, answers and error codes as its `docs/api.md`, with
 * its users and devices in memory. `failure` makes requests go wrong before
 * they do anything, `afterwards` after they did.
 */

/** The secret the stand-in accepts. */
export const MAILBOX_SECRET = "mailbox-secret-for-tests-0123456789abcdef";

interface FakeDevice {
  id: number;
  name: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
  canSend: boolean;
}

interface FakeUser {
  id: number;
  address: string;
  status: "active" | "disabled";
  devices: FakeDevice[];
}

/** A request the stand-in got. */
interface SeenRequest {
  method: string;
  path: string;
  authorization: string | null;
  body: string;
}

/** Answers instead of the normal ones, for requests with this method (or any). */
interface Failure {
  method?: string;
  answer: () => Response | Promise<Response>;
}

/** Runs once a request did its work, and may give another answer than its own. */
type Afterwards = (
  request: SeenRequest,
  answer: Response,
) => Response | Promise<Response>;

const CREATED_AT = "2026-12-27T14:04:05Z";

const ok = (data: unknown, status = 200): Response =>
  Response.json({ success: true, data }, { status });
const refuse = (status: number, code: string): Response =>
  Response.json({ success: false, error: `text of ${code}`, code }, { status });

export class FakeMailboxServer {
  users: FakeUser[] = [];
  seen: SeenRequest[] = [];
  failure: Failure | null = null;
  afterwards: Afterwards | null = null;
  /** What a change answers as `sendingKeyPending`. */
  pending = false;
  /** High, so an id is not found by chance in a page. */
  #nextId = 7_000_001;
  readonly #server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => this.#handle(request),
  });

  get url(): string {
    return `http://127.0.0.1:${this.#server.port}`;
  }

  reset(): void {
    this.users = [];
    this.seen = [];
    this.failure = null;
    this.afterwards = null;
    this.pending = false;
  }

  /** The requests that change something. */
  get changes(): SeenRequest[] {
    return this.seen.filter(({ method }) => method !== "GET");
  }

  addUser(address: string, devices: Partial<FakeDevice>[] = []): FakeUser {
    const user: FakeUser = {
      id: this.#nextId++,
      address,
      status: "active",
      devices: devices.map((device) => ({
        id: this.#nextId++,
        name: "phone",
        revokedAt: null,
        lastUsedAt: null,
        canSend: true,
        ...device,
      })),
    };
    this.users.push(user);
    return user;
  }

  /** The passwords of a device, made from its id so a test knows them. */
  static passwords(id: number): { imap: string; smtp: string } {
    return { imap: `imap-pass-${id}`, smtp: `bm_live_smtp${id}` };
  }

  #createDevice(user: FakeUser, name: string): Response {
    if (name.trim() === "" || name.length > 64) return refuse(400, "INVALID_NAME");
    if (user.status === "disabled") return refuse(409, "USER_DISABLED");
    if (user.devices.some((d) => d.name === name && d.revokedAt === null)) {
      return refuse(409, "DEVICE_NAME_TAKEN");
    }
    const device: FakeDevice = {
      id: this.#nextId++,
      name,
      revokedAt: null,
      lastUsedAt: null,
      canSend: true,
    };
    user.devices.push(device);
    const { imap, smtp } = FakeMailboxServer.passwords(device.id);
    return ok(
      {
        device: deviceJson(device),
        imap: { userName: user.address, password: imap },
        smtp: { userName: "apikey", password: smtp },
      },
      201,
    );
  }

  async stop(): Promise<void> {
    await this.#server.stop(true);
  }

  async #handle(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    const body = await request.text();
    const seen: SeenRequest = {
      method: request.method,
      path,
      authorization: request.headers.get("authorization"),
      body,
    };
    this.seen.push(seen);
    const failure = this.failure;
    if (failure && (failure.method ?? request.method) === request.method) {
      return failure.answer();
    }
    if (request.headers.get("authorization") !== `Bearer ${MAILBOX_SECRET}`) {
      return refuse(401, "UNAUTHORIZED");
    }
    const answer = this.#route(request.method, path, body);
    return this.afterwards ? this.afterwards(seen, answer) : answer;
  }

  #route(method: string, path: string, body: string): Response {
    const text = (key: "address" | "name"): string => {
      const parsed: unknown = JSON.parse(body);
      const value: unknown =
        typeof parsed === "object" && parsed !== null
          ? Reflect.get(parsed, key)
          : undefined;
      return typeof value === "string" ? value : "";
    };
    const address = (): string => text("address");
    const parts = path.replace("/api/v1/users", "").split("/").filter(Boolean);
    if (!path.startsWith("/api/v1/users"))
      return new Response("404 page", { status: 404 });
    if (parts.length === 0) {
      if (method === "GET") return ok(this.users.map(userJson));
      if (address().includes(" ")) return refuse(400, "INVALID_ADDRESS");
      if (this.users.some((user) => user.address === address())) {
        return refuse(409, "USER_EXISTS");
      }
      return ok(userJson(this.addUser(address())), 201);
    }
    const user = this.users.find(({ id }) => String(id) === parts[0]);
    if (!user) return refuse(404, "USER_NOT_FOUND");
    const change = (): Response => ok({ sendingKeyPending: this.pending });
    if (method === "DELETE" && parts.length === 1) {
      if (address() !== user.address) return refuse(400, "NOT_CONFIRMED");
      this.users = this.users.filter((other) => other !== user);
      return change();
    }
    if (parts[1] === "disable" || parts[1] === "enable") {
      user.status = parts[1] === "disable" ? "disabled" : "active";
      return change();
    }
    if (parts.length === 2 && method === "POST") {
      return this.#createDevice(user, text("name"));
    }
    if (parts.length === 2) return ok(user.devices.map(deviceJson));
    const device = user.devices.find(
      ({ id, revokedAt }) => String(id) === parts[2] && revokedAt === null,
    );
    if (!device) return refuse(404, "DEVICE_NOT_FOUND");
    device.revokedAt = CREATED_AT;
    device.canSend = false;
    return change();
  }
}

const userJson = ({ id, address, status }: FakeUser) => ({
  id,
  address,
  status,
  createdAt: CREATED_AT,
});

const deviceJson = (device: FakeDevice) => ({
  ...device,
  label: "a1b2",
  createdAt: CREATED_AT,
});
