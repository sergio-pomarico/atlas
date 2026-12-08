import {
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";

const mode = {
  connect: false,
  disconnect: false,
  init: false,
  migrations: false,
  serverStop: false,
};
const containerStop = jest.fn(() => Promise.resolve());
const poolEnd = jest.fn(() => Promise.resolve());
const serverStop = jest.fn(() =>
  mode.serverStop
    ? Promise.reject(new Error("server stop fixture failure"))
    : Promise.resolve()
);
const postgresDisconnect = jest.fn(() => {
  if (mode.disconnect) {
    return Promise.reject(new Error("disconnect fixture failure"));
  }
  return Promise.resolve();
});
const redisDisconnect = jest.fn(() => {
  if (mode.disconnect) {
    return Promise.reject(new Error("disconnect fixture failure"));
  }
  return Promise.resolve();
});
const prismaInit = jest.fn(() => {
  if (mode.init) {
    return Promise.reject(new Error("init fixture failure"));
  }
  return Promise.resolve();
});
const redisConnect = jest.fn(() => {
  if (mode.connect) {
    return Promise.reject(new Error("connect fixture failure"));
  }
  return Promise.resolve();
});
const deletePasswordResets = jest.fn(() => Promise.resolve());
const deleteSessions = jest.fn(() => Promise.resolve());
const deleteUsers = jest.fn(() => Promise.resolve());
const postgresClient = {
  $disconnect: postgresDisconnect,
  passwordReset: { deleteMany: deletePasswordResets },
  session: { deleteMany: deleteSessions },
  user: { deleteMany: deleteUsers },
};
const container = {
  getHost: () => "127.0.0.1",
  getMappedPort: () => 54_321,
  start: async () => container,
  stop: containerStop,
  withEnvironment: () => container,
  withExposedPorts: () => container,
  withWaitStrategy: () => container,
};

jest.unstable_mockModule("testcontainers", () => ({
  GenericContainer: jest.fn(() => container),
  Wait: { forLogMessage: jest.fn() },
}));
jest.unstable_mockModule("node:child_process", () => ({
  execFile: (
    _command: string,
    _args: string[],
    options: { env: NodeJS.ProcessEnv },
    callback: (error: Error | null) => void
  ) => {
    expect(options.env.DATABASE_URL).toContain("/atlas_test");
    callback(mode.migrations ? new Error("migration fixture failure") : null);
  },
}));
jest.unstable_mockModule("@shared/infrastructure/services/prisma.ts", () => ({
  PrismaService: jest.fn(() => ({
    getClient: () => postgresClient,
    init: prismaInit,
  })),
}));
jest.unstable_mockModule("@shared/infrastructure/services/redis.ts", () => ({
  RedisService: jest.fn(() => ({
    connect: redisConnect,
    disconnect: redisDisconnect,
  })),
}));
jest.unstable_mockModule("pg", () => ({
  Pool: jest.fn(() => ({ end: poolEnd })),
}));
jest.unstable_mockModule("@shared/infrastructure/server.ts", () => ({
  Server: jest.fn(() => ({ app: {}, stop: serverStop })),
}));

let startPostgresTestDatabase: typeof import("@helpers/test/postgres.ts").startPostgresTestDatabase;
let startRedisTestService: typeof import("@helpers/test/redis.ts").startRedisTestService;
let restoreForgotPasswordSnapshots: typeof import("./harness.ts").restoreForgotPasswordSnapshots;
let startForgotPasswordE2EContext: typeof import("./harness.ts").startForgotPasswordE2EContext;
let sharedContainer: typeof import("@shared/infrastructure/container.ts")["default"];
let authContainer: typeof import("@modules/auth/infrastructure/container.ts")["default"];

beforeAll(async () => {
  ({ restoreForgotPasswordSnapshots, startForgotPasswordE2EContext } =
    await import("./harness.ts"));
  ({ startPostgresTestDatabase } = await import("@helpers/test/postgres.ts"));
  ({ startRedisTestService } = await import("@helpers/test/redis.ts"));
  ({ default: sharedContainer } = await import(
    "@shared/infrastructure/container.ts"
  ));
  ({ default: authContainer } = await import(
    "@modules/auth/infrastructure/container.ts"
  ));
});

afterEach(() => {
  mode.connect = false;
  mode.disconnect = false;
  mode.init = false;
  mode.migrations = false;
  mode.serverStop = false;
  containerStop.mockClear();
  postgresDisconnect.mockClear();
  redisDisconnect.mockClear();
  prismaInit.mockClear();
  redisConnect.mockClear();
  deletePasswordResets.mockClear();
  deleteSessions.mockClear();
  deleteUsers.mockClear();
  poolEnd.mockClear();
  serverStop.mockClear();
});

describe("forgot-password test resource ownership", () => {
  it.each([
    "migration",
    "prisma init",
  ] as const)("stops PostgreSQL container when %s setup fails", async (failure) => {
    mode.migrations = failure === "migration";
    mode.init = failure === "prisma init";

    await expect(startPostgresTestDatabase()).rejects.toThrow(
      failure === "migration"
        ? "migration fixture failure"
        : "init fixture failure"
    );

    expect(containerStop).toHaveBeenCalledTimes(1);
    if (failure === "prisma init") {
      expect(postgresDisconnect).toHaveBeenCalledTimes(1);
    }
  });

  it("stops Redis container when connection startup fails", async () => {
    mode.connect = true;

    await expect(startRedisTestService()).rejects.toThrow(
      "connect fixture failure"
    );

    expect(redisConnect).toHaveBeenCalledTimes(1);
    expect(redisDisconnect).toHaveBeenCalledTimes(1);
    expect(containerStop).toHaveBeenCalledTimes(1);
  });

  it("attempts PostgreSQL container stop when disconnect fails", async () => {
    const started = await startPostgresTestDatabase();
    mode.disconnect = true;

    await expect(started.stop()).rejects.toThrow("disconnect fixture failure");

    expect(postgresDisconnect).toHaveBeenCalledTimes(1);
    expect(containerStop).toHaveBeenCalledTimes(1);
  });

  it("attempts Redis container stop when disconnect fails", async () => {
    const started = await startRedisTestService();
    mode.disconnect = true;

    await expect(started.stop()).rejects.toThrow("disconnect fixture failure");

    expect(redisDisconnect).toHaveBeenCalledTimes(1);
    expect(containerStop).toHaveBeenCalledTimes(1);
  });

  it("continues restoring shared bindings and spies after auth restore fails", () => {
    const calls: string[] = [];
    const auth = {
      restore: jest.fn(() => {
        calls.push("auth");
        throw new Error("auth restore fixture failure");
      }),
    };
    const shared = { restore: jest.fn(() => calls.push("shared")) };
    const restoreSpies = jest.fn(() => calls.push("spies"));

    const restoreFailures = restoreForgotPasswordSnapshots(
      auth,
      shared,
      restoreSpies
    );

    expect(restoreFailures).toHaveLength(1);
    expect(calls).toEqual(["auth", "shared", "spies"]);
  });

  it("runs context.stop closures and restores its snapshots after one close rejects", async () => {
    const calls: string[] = [];
    const snapshotShared = sharedContainer.snapshot.bind(sharedContainer);
    const snapshotAuth = authContainer.snapshot.bind(authContainer);
    const restoreShared = sharedContainer.restore.bind(sharedContainer);
    const restoreAuth = authContainer.restore.bind(authContainer);
    jest.spyOn(sharedContainer, "snapshot").mockImplementation(() => {
      calls.push("shared snapshot");
      return snapshotShared();
    });
    jest.spyOn(authContainer, "snapshot").mockImplementation(() => {
      calls.push("auth snapshot");
      return snapshotAuth();
    });
    jest.spyOn(authContainer, "restore").mockImplementation(() => {
      calls.push("auth restore");
      return restoreAuth();
    });
    jest.spyOn(sharedContainer, "restore").mockImplementation(() => {
      calls.push("shared restore");
      return restoreShared();
    });
    mode.disconnect = true;
    mode.serverStop = true;

    const context = await startForgotPasswordE2EContext();
    await expect(context.stop()).rejects.toThrow("server stop fixture failure");

    expect(serverStop).toHaveBeenCalledTimes(1);
    expect(poolEnd).toHaveBeenCalledTimes(1);
    expect(redisDisconnect).toHaveBeenCalledTimes(1);
    expect(postgresDisconnect).toHaveBeenCalledTimes(1);
    expect(containerStop).toHaveBeenCalledTimes(2);
    expect(calls).toEqual([
      "shared snapshot",
      "auth snapshot",
      "auth restore",
      "shared restore",
    ]);
    await context.stop();
    expect(serverStop).toHaveBeenCalledTimes(1);
  });

  it("runs the reset privacy callback after drain and continues cleanup if it throws", async () => {
    const context = await startForgotPasswordE2EContext();
    const order: string[] = [];
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    }).then(() => {
      order.push("drained");
    });
    context.track(pending);
    context.users.set("privacy-fixture@example.test", "user-id");
    deletePasswordResets.mockImplementationOnce(() => {
      order.push("delete resets");
      return Promise.resolve();
    });
    deleteSessions.mockImplementationOnce(() => {
      order.push("delete sessions");
      return Promise.resolve();
    });
    deleteUsers.mockImplementationOnce(() => {
      order.push("delete users");
      return Promise.resolve();
    });

    const resetting = context.reset(() => {
      order.push("privacy assertion");
      throw new Error("privacy assertion fixture failure");
    });
    expect(order).toEqual([]);
    release();
    await expect(resetting).rejects.toThrow(
      "privacy assertion fixture failure"
    );

    expect(order).toEqual([
      "drained",
      "privacy assertion",
      "delete resets",
      "delete sessions",
      "delete users",
    ]);
    expect(redisConnect).toHaveBeenCalledTimes(2);
    expect(deletePasswordResets).toHaveBeenCalledTimes(1);
    expect(deleteSessions).toHaveBeenCalledTimes(1);
    expect(deleteUsers).toHaveBeenCalledTimes(1);
    await context.stop();
  });
});
