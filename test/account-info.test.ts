import http from "node:http";

import { AccountInfo } from "@meshsdk/common";
import { resolveRewardAddress } from "@meshsdk/core-cst";
import {
  BlockfrostProvider,
  IagonInsightProvider,
  NexusProvider,
  YaciProvider,
} from "@meshsdk/provider";

type Answer = { status?: number; body?: unknown };

const STAKE = "stake_test1mine";

let answer: (url: URL) => Answer;
let requests: string[] = [];
let baseUrl: string;

const server = http.createServer((req, res) => {
  requests.push(req.url!);
  const { status = 200, body } = answer(new URL(req.url!, baseUrl));
  res.statusCode = status;
  if (body !== undefined) res.setHeader("content-type", "application/json");
  res.end(body === undefined ? "" : JSON.stringify(body));
});

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${port}`;
});

beforeEach(() => {
  requests = [];
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const fetchAccount = (
  provider: { fetchAccountInfo(address: string): Promise<AccountInfo> },
  body: unknown,
) => {
  answer = () => ({ body });
  return provider.fetchAccountInfo(STAKE);
};

const options = { timeoutMs: 300 };

describe.each([
  ["Blockfrost", () => new BlockfrostProvider(baseUrl, options)],
  ["Iagon", () => new IagonInsightProvider("key", baseUrl, options)],
])("%s account state", (_name, create) => {
  it.each([
    ["registered and delegated", true, true, 210, true],
    ["registered only", false, true, 210, true],
    ["deregistered", false, false, 218, false],
    ["seen but never registered", false, false, null, false],
  ])(
    "reports an account that is %s",
    async (_state, delegated, registered, activeEpoch, expected) => {
      const account = await fetchAccount(create(), {
        active: delegated,
        registered,
        active_epoch: activeEpoch,
      });
      expect(account.active).toBe(expected);
    },
  );

  it.each([
    ["delegated", { active: true, active_epoch: null }, true],
    ["with an active epoch", { active: false, active_epoch: 218 }, true],
    ["with a null active epoch", { active: false, active_epoch: null }, false],
    ["without an active epoch", { active: false }, false],
  ])(
    "judges an account %s when the server has no `registered`",
    async (_state, body, expected) => {
      expect((await fetchAccount(create(), body)).active).toBe(expected);
    },
  );
});

describe("Nexus account state", () => {
  const create = () =>
    new NexusProvider(baseUrl, undefined, undefined, options);

  it.each([
    ["registered and delegated", true, true, 210, true],
    ["registered only", false, true, 210, true],
    ["deregistered", false, false, 218, false],
    ["seen but never registered", false, false, null, false],
  ])(
    "reports an account that is %s",
    async (_state, active, registered, activeEpoch, expected) => {
      const account = await fetchAccount(create(), {
        active,
        registered,
        activeEpoch,
      });
      expect(account.active).toBe(expected);
    },
  );

  it.each([
    ["`active` true", { registered: null, active: true }, true],
    ["`active` false", { registered: null, active: false }, false],
    [
      "`active` false despite an epoch",
      { active: false, activeEpoch: 218 },
      false,
    ],
    ["only an active epoch", { registered: null, activeEpoch: 218 }, true],
    ["a null active epoch only", { activeEpoch: null }, false],
  ])("falls back without `registered`: %s", async (_state, body, expected) => {
    expect((await fetchAccount(create(), body)).active).toBe(expected);
  });
});

type Kind = "registrations" | "deregistrations";

type Certificate = {
  address: string;
  type: "STAKE_REGISTRATION" | "STAKE_DEREGISTRATION";
  slot: number;
  tx_index: number;
  cert_index: number;
};

const certificate = (
  type: Certificate["type"],
  slot: number,
  tx_index = 0,
  cert_index = 0,
  address = STAKE,
): Certificate => ({ address, type, slot, tx_index, cert_index });

const registration = (slot: number, tx = 0, cert = 0, address = STAKE) =>
  certificate("STAKE_REGISTRATION", slot, tx, cert, address);

const deregistration = (slot: number, tx = 0, cert = 0, address = STAKE) =>
  certificate("STAKE_DEREGISTRATION", slot, tx, cert, address);

/** Certificates of other addresses, all in one slot */
const others = (count: number, slot: number, make = registration) =>
  Array.from({ length: count }, (_, i) =>
    make(slot, i + 10, 0, `stake_test1other${i}`),
  );

const EMPTY_ACCOUNT = {
  stake_address: STAKE,
  controlled_amount: 5000000,
  withdrawable_amount: 0,
  pool_id: null,
};

/** A store whose lists are given newest slot first and are served in pages */
const store = (
  lists: Partial<Record<Kind, Certificate[]>>,
  account: object = EMPTY_ACCOUNT,
  failures: Partial<Record<Kind, Answer>> = {},
) => {
  answer = ({ pathname, searchParams }) => {
    if (pathname.startsWith("/accounts/")) return { body: account };
    const kind = pathname.replace("/stake/", "") as Kind;
    const failure = failures[kind];
    if (failure) return failure;
    const page = Number(searchParams.get("page"));
    const count = Number(searchParams.get("count"));
    const rows = lists[kind] ?? [];
    return { body: rows.slice((page - 1) * count, page * count) };
  };
};

const yaci = () => new YaciProvider(baseUrl, undefined, options);

const isActive = async () => (await yaci().fetchAccountInfo(STAKE)).active;

const pagesRead = (kind: Kind) =>
  requests
    .filter((url) => url.startsWith(`/stake/${kind}?`))
    .map((url) => Number(new URL(url, baseUrl).searchParams.get("page")));

describe("Yaci account state", () => {
  it.each([
    ["a pool", { pool_id: "pool1abc", withdrawable_amount: 0 }],
    ["rewards", { pool_id: null, withdrawable_amount: 1 }],
  ])(
    "is active with %s, without reading certificates",
    async (_sign, fields) => {
      store({}, { ...EMPTY_ACCOUNT, ...fields });
      expect(await isActive()).toBe(true);
      expect(requests).toEqual([`/accounts/${STAKE}`]);
    },
  );

  it("reads the first page of both certificate lists", async () => {
    store({});
    await isActive();
    expect([...requests].sort()).toEqual([
      `/accounts/${STAKE}`,
      "/stake/deregistrations?page=1&count=100",
      "/stake/registrations?page=1&count=100",
    ]);
  });

  it.each<[string, Certificate[], Certificate[], boolean]>([
    ["never registered", [], [], false],
    ["registered", [registration(20)], [], true],
    ["deregistered later", [registration(20)], [deregistration(30)], false],
    [
      "registered again",
      [registration(40), registration(20)],
      [deregistration(30)],
      true,
    ],
    [
      "deregistered in a later slot with lower indexes",
      [registration(20, 5, 5)],
      [deregistration(30, 0, 0)],
      false,
    ],
    [
      "deregistered, then registered in one transaction",
      [registration(20, 1, 1)],
      [deregistration(20, 1, 0)],
      true,
    ],
    [
      "registered, then deregistered in one transaction",
      [registration(20, 1, 0)],
      [deregistration(20, 1, 1)],
      false,
    ],
    [
      "registered in a later transaction of the block",
      [registration(20, 2, 0)],
      [deregistration(20, 1, 3)],
      true,
    ],
    [
      "deregistered in a later transaction of the block",
      [registration(20, 1, 3)],
      [deregistration(20, 2, 0)],
      false,
    ],
  ])(
    "judges an account %s",
    async (_history, registrations, deregistrations, expected) => {
      // Certificates of other addresses, newer than all of its own
      store({
        registrations: [...others(3, 90), ...registrations],
        deregistrations: [...others(3, 90, deregistration), ...deregistrations],
      });
      expect(await isActive()).toBe(expected);
    },
  );

  it("asks for the certificates of the stake address of a wallet", async () => {
    const wallet =
      "addr_test1qpvx0sacufuypa2k4sngk7q40zc5c4npl337uusdh64kv0uafhxhu32" +
      "dys6pvn6wlw8dav6cmp4pmtv7cc3yel9uu0nq93swx9";
    const stake = resolveRewardAddress(wallet);
    store({ registrations: [registration(20, 0, 0, stake)] });

    expect((await yaci().fetchAccountInfo(wallet)).active).toBe(true);
    expect(requests[0]).toBe(`/accounts/${stake}`);
  });

  it("gives the balance and the rewards as strings", async () => {
    store(
      {},
      {
        ...EMPTY_ACCOUNT,
        controlled_amount: 1234567890,
        withdrawable_amount: 42,
        pool_id: "pool1abc",
      },
    );
    expect(await yaci().fetchAccountInfo(STAKE)).toMatchObject({
      poolId: "pool1abc",
      balance: "1234567890",
      rewards: "42",
    });
  });
});

describe("Yaci certificate pages", () => {
  it("finds a certificate on the second page", async () => {
    store({ registrations: [...others(100, 90), registration(20)] });
    expect(await isActive()).toBe(true);
    expect(pagesRead("registrations")).toEqual([1, 2]);
  });

  it.each<[Kind, typeof registration, typeof registration, boolean]>([
    ["registrations", registration, deregistration, true],
    ["deregistrations", deregistration, registration, false],
  ])(
    "reads the rest of a slot of %s on the next page",
    async (kind, own, opposite, expected) => {
      const otherKind =
        kind === "registrations" ? "deregistrations" : "registrations";
      store({
        [kind]: [...others(99, 50), own(50, 1, 0), own(50, 1, 2)],
        [otherKind]: [opposite(50, 1, 1)],
      });
      expect(await isActive()).toBe(expected);
    },
  );

  it("takes a page with fewer than 100 rows as the last", async () => {
    store({
      registrations: others(99, 90),
      deregistrations: others(99, 90, deregistration),
    });
    expect(await isActive()).toBe(false);
    expect(pagesRead("registrations")).toEqual([1]);
    expect(pagesRead("deregistrations")).toEqual([1]);
  });

  const tenPages = Array.from({ length: 10 }, (_, i) => i + 1);

  it.each([
    ["finds", 10, true],
    ["does not look for", 11, false],
  ])("%s a registration on page %i", async (_verb, page, expected) => {
    store({
      registrations: [...others((page - 1) * 100, 90), registration(20)],
      deregistrations: others(99, 90, deregistration),
    });

    expect(await isActive()).toBe(expected);
    expect(pagesRead("registrations")).toEqual(tenPages);
    expect(pagesRead("deregistrations")).toEqual([1]);
  });

  it.each([
    ["newer than", 91, true],
    ["in the slot of", 90, false],
    ["older than", 20, false],
  ])(
    "judges a registration %s the last deregistration it reads",
    async (_age, slot, expected) => {
      // Its own deregistration may be on the page that is not read
      store({
        registrations: [registration(slot)],
        deregistrations: others(1100, 90, deregistration),
      });

      expect(await isActive()).toBe(expected);
      expect(pagesRead("deregistrations")).toEqual(tenPages);
    },
  );
});

describe("Yaci certificate failures", () => {
  const missing = {
    status: 404,
    body: { status: 404, detail: "No endpoint GET /api/v1/stake/list." },
  };

  it.each([
    ["names the missing endpoint", missing],
    ["is empty", { status: 404 }],
  ])(
    "is not active when the store has no certificate lists and its 404 %s",
    async (_case, failure) => {
      store({}, EMPTY_ACCOUNT, {
        registrations: failure,
        deregistrations: failure,
      });
      expect(await yaci().fetchAccountInfo(STAKE)).toMatchObject({
        active: false,
        balance: "5000000",
      });
    },
  );

  it.each<[Kind, number, string]>([
    ["registrations", 500, "unavailable"],
    ["registrations", 429, "rateLimited"],
    ["deregistrations", 500, "unavailable"],
    ["deregistrations", 429, "rateLimited"],
  ])("rejects when %s answer %i", async (kind, status, errorKind) => {
    store({ registrations: [registration(20)] }, EMPTY_ACCOUNT, {
      [kind]: { status, body: { status, error: "failed" } },
    });
    await expect(yaci().fetchAccountInfo(STAKE)).rejects.toMatchObject({
      name: "ProviderError",
      kind: errorKind,
      status,
    });
  });
});
