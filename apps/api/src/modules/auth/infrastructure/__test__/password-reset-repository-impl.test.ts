import { UserStatus } from "@atlas/entities/user.ts";
import {
  type StartedPostgresTestDatabase,
  startPostgresTestDatabase,
} from "@helpers/test/postgres.ts";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { PasswordResetCodeService } from "@modules/auth/infrastructure/password-reset-code-service.ts";
import { PasswordResetRepositoryImpl } from "@modules/auth/infrastructure/password-reset-repository-impl.ts";
import type { Logger } from "@shared/infrastructure/services/logger.ts";
import type { SecretManagerService } from "@shared/infrastructure/services/secret-manager.ts";

const SECRET =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const logger = { error: () => undefined } as unknown as Logger;

describe("PasswordResetRepositoryImpl integration", () => {
  let postgres: StartedPostgresTestDatabase;
  let phoneNumber = 3_000_000_000;

  beforeAll(async () => {
    postgres = await startPostgresTestDatabase();
  }, 60_000);

  beforeEach(async () => {
    phoneNumber = 3_000_000_000;
    await postgres.prisma.passwordReset.deleteMany();
    await postgres.prisma.session.deleteMany();
    await postgres.prisma.user.deleteMany();
  });

  afterAll(async () => {
    await postgres?.stop();
  }, 60_000);

  it("enforces the PasswordReset database constraints", async () => {
    const user = await createUser("constraints@example.com");
    const issuedAt = await databaseClock();

    await expect(
      postgres.prisma.passwordReset.create({
        data: {
          userId: user.id,
          codeDigest: "a".repeat(64),
          failedAttempts: -1,
          lastIssuedAt: issuedAt,
          expiresAt: new Date(issuedAt.getTime() + 1),
        },
      })
    ).rejects.toThrow();
    await expect(
      postgres.prisma.passwordReset.create({
        data: {
          userId: user.id,
          codeDigest: "a".repeat(64),
          lastIssuedAt: issuedAt,
          expiresAt: new Date(issuedAt.getTime() - 1),
        },
      })
    ).rejects.toThrow();
    await expect(
      postgres.prisma.passwordReset.create({
        data: {
          userId: user.id,
          codeDigest: "a".repeat(64),
          failedAttempts: 6,
          lastIssuedAt: issuedAt,
          expiresAt: new Date(issuedAt.getTime() + 1),
        },
      })
    ).rejects.toThrow();
    await expect(
      postgres.prisma.passwordReset.create({
        data: {
          userId: user.id,
          codeDigest: "a".repeat(64),
          lastIssuedAt: issuedAt,
          expiresAt: issuedAt,
        },
      })
    ).rejects.toThrow();
    await expect(
      postgres.prisma.passwordReset.create({
        data: {
          userId: "missing-user",
          codeDigest: "a".repeat(64),
          lastIssuedAt: issuedAt,
          expiresAt: new Date(issuedAt.getTime() + 1),
        },
      })
    ).rejects.toThrow();
  });

  it("enforces one reset per user and cascades with its user", async () => {
    const user = await createUser("cascade@example.com");
    const issuedAt = await databaseClock();
    const data = {
      userId: user.id,
      codeDigest: "a".repeat(64),
      lastIssuedAt: issuedAt,
      expiresAt: new Date(issuedAt.getTime() + 1),
    };

    await postgres.prisma.passwordReset.create({ data });
    await expect(
      postgres.prisma.passwordReset.create({ data })
    ).rejects.toThrow();
    await postgres.prisma.user.delete({ where: { id: user.id } });
    expect(await postgres.prisma.passwordReset.count()).toBe(0);
  });

  it.each([
    ["active verified", UserStatus.ACTIVE, true, 0, "issued"],
    ["blocked after five failures", UserStatus.BLOCKED, true, 5, "issued"],
    ["inactive", UserStatus.INACTIVE, true, 0, "not-issued"],
    ["unverified", UserStatus.ACTIVE, false, 0, "not-issued"],
    ["blocked before five failures", UserStatus.BLOCKED, true, 4, "not-issued"],
  ])("%s follows current eligibility without unrelated writes", async (_label, status, verified, failedLoginAttempts, expected) => {
    const user = await createUser(
      `${_label.replaceAll(" ", "-")}@example.com`,
      {
        status,
        verified,
        failedLoginAttempts,
      }
    );
    const repository = createRepository([7]);

    const result = await repository.issue(user.email);

    expect(result.isSuccess).toBe(true);
    expect(result.getData().kind).toBe(expected);
    expect(await postgres.prisma.passwordReset.count()).toBe(
      expected === "issued" ? 1 : 0
    );
    expect(
      await postgres.prisma.user.findUniqueOrThrow({ where: { id: user.id } })
    ).toMatchObject({
      password: "hashed-password",
      status,
      failedLoginAttempts,
    });
  });

  it("does not issue for a missing exact email", async () => {
    const result = await createRepository([7]).issue("missing@example.com");

    expect(result.isSuccess).toBe(true);
    expect(result.getData()).toEqual({ kind: "not-issued" });
    expect(await postgres.prisma.passwordReset.count()).toBe(0);
  });

  it("persists only a digest with the database clock and the configured lifetime", async () => {
    const user = await createUser("issued@example.com");
    const session = await postgres.prisma.session.create({
      data: {
        userId: user.id,
        ipAddress: "127.0.0.1",
        expiresAt: new Date("2030-01-01T00:00:00.000Z"),
      },
    });
    const repository = createRepository([7]);

    const result = await repository.issue(user.email);
    const reset = await postgres.prisma.passwordReset.findUniqueOrThrow({
      where: { userId: user.id },
    });

    expect(result.isSuccess).toBe(true);
    expect(result.getData()).toEqual({ kind: "issued", code: "00000007" });
    expect(reset.codeDigest).toMatch(DIGEST_PATTERN);
    expect(JSON.stringify(reset)).not.toContain("00000007");
    expect(reset.failedAttempts).toBe(0);
    expect(reset.expiresAt.getTime() - reset.lastIssuedAt.getTime()).toBe(
      900_000
    );
    await expect(
      createCodeService([7]).matches(
        { userId: user.id, issuedAt: reset.lastIssuedAt },
        "00000007",
        reset.codeDigest ?? ""
      )
    ).resolves.toBe(true);
    expect(
      await postgres.prisma.session.findUniqueOrThrow({
        where: { id: session.id },
      })
    ).toEqual(session);
  });

  it("rejects during the persisted cooldown without modifying the reset", async () => {
    const user = await createUser("cooldown@example.com");
    const issuedAt = await databaseClock();
    const original = await postgres.prisma.passwordReset.create({
      data: {
        userId: user.id,
        codeDigest: "a".repeat(64),
        failedAttempts: 3,
        lastIssuedAt: issuedAt,
        expiresAt: new Date(issuedAt.getTime() + 900_000),
      },
    });

    const result = await createRepository([8]).issue(user.email);
    const persisted = await postgres.prisma.passwordReset.findUniqueOrThrow({
      where: { userId: user.id },
    });

    expect(result.getData()).toEqual({ kind: "not-issued" });
    expect(persisted).toEqual(original);
  });

  it("replaces an expired cooldown reset, resets attempts, and skips the prior code", async () => {
    const user = await createUser("replacement@example.com");
    const previousIssuedAt = new Date(
      (await databaseClock()).getTime() - 61_000
    );
    const previousService = createCodeService([7]);
    const previousDigest = await previousService.digest(
      { userId: user.id, issuedAt: previousIssuedAt },
      "00000007"
    );
    await postgres.prisma.passwordReset.create({
      data: {
        userId: user.id,
        codeDigest: previousDigest,
        failedAttempts: 5,
        lastIssuedAt: previousIssuedAt,
        expiresAt: new Date(previousIssuedAt.getTime() + 900_000),
      },
    });

    const result = await createRepository([7, 8]).issue(user.email);
    const reset = await postgres.prisma.passwordReset.findUniqueOrThrow({
      where: { userId: user.id },
    });

    expect(result.getData()).toEqual({ kind: "issued", code: "00000008" });
    expect(reset.failedAttempts).toBe(0);
    await expect(
      previousService.matches(
        { userId: user.id, issuedAt: reset.lastIssuedAt },
        "00000007",
        reset.codeDigest ?? ""
      )
    ).resolves.toBe(false);
  });

  it("rolls back a replacement when no distinct candidate is available", async () => {
    const user = await createUser("rollback@example.com");
    const issuedAt = new Date((await databaseClock()).getTime() - 61_000);
    const service = createCodeService([7]);
    const original = await postgres.prisma.passwordReset.create({
      data: {
        userId: user.id,
        codeDigest: await service.digest(
          { userId: user.id, issuedAt },
          "00000007"
        ),
        failedAttempts: 2,
        lastIssuedAt: issuedAt,
        expiresAt: new Date(issuedAt.getTime() + 900_000),
      },
    });

    const result = await new PasswordResetRepositoryImpl(
      postgres.prismaService,
      service,
      logger
    ).issue(user.email);

    expect(result.isSuccess).toBe(false);
    expect(
      await postgres.prisma.passwordReset.findUniqueOrThrow({
        where: { userId: user.id },
      })
    ).toEqual(original);
  });

  it("allows reissuance after cooldown when the prior digest is null", async () => {
    const user = await createUser("null-digest@example.com");
    const issuedAt = new Date((await databaseClock()).getTime() - 61_000);
    await postgres.prisma.passwordReset.create({
      data: {
        userId: user.id,
        codeDigest: null,
        failedAttempts: 5,
        lastIssuedAt: issuedAt,
        expiresAt: new Date(issuedAt.getTime() + 900_000),
      },
    });

    const result = await createRepository([7]).issue(user.email);
    const persisted = await postgres.prisma.passwordReset.findUniqueOrThrow({
      where: { userId: user.id },
    });

    expect(result.getData()).toEqual({ kind: "issued", code: "00000007" });
    expect(persisted.failedAttempts).toBe(0);
    expect(persisted.codeDigest).toMatch(DIGEST_PATTERN);
  });

  it.each([
    [
      "preparation",
      (service: PasswordResetCodeService) => {
        service.ensureReady = () => Promise.reject(new Error("unavailable"));
      },
    ],
    [
      "generation",
      (service: PasswordResetCodeService) => {
        service.generate = () => {
          throw new Error("random source failure");
        };
      },
    ],
    [
      "digest",
      (service: PasswordResetCodeService) => {
        service.digest = () => Promise.reject(new Error("digest failure"));
      },
    ],
  ])("does not persist and logs only a static event when %s fails", async (_label, breakService) => {
    const user = await createUser(`${_label}@example.com`);
    const service = createCodeService([7]);
    const error = jest.fn();
    breakService(service);
    const repository = new PasswordResetRepositoryImpl(
      postgres.prismaService,
      service,
      { error } as unknown as Logger
    );

    const result = await repository.issue(user.email);

    expect(result.isSuccess).toBe(false);
    expect(await postgres.prisma.passwordReset.count()).toBe(0);
    expect(error).toHaveBeenCalledWith("password_reset_issuance_failed");
    expect(error.mock.calls.flat()).not.toContain(user.email);
  });

  it("rolls back a write when commit fails", async () => {
    const user = await createUser("commit-failure@example.com");
    const originalTransaction = postgres.prisma.$transaction.bind(
      postgres.prisma
    );
    const transaction = jest
      .spyOn(postgres.prisma, "$transaction")
      .mockImplementation((async (
        callback: (tx: unknown) => Promise<unknown>
      ) =>
        originalTransaction(async (tx) => {
          await callback(tx);
          throw new Error("commit failure");
        })) as never);

    const result = await createRepository([7]).issue(user.email);

    transaction.mockRestore();
    expect(result.isSuccess).toBe(false);
    expect(await postgres.prisma.passwordReset.count()).toBe(0);
  });

  it("preserves the prior reset when persistence rejects the new digest", async () => {
    const user = await createUser("persistence-failure@example.com");
    const issuedAt = new Date((await databaseClock()).getTime() - 61_000);
    const original = await postgres.prisma.passwordReset.create({
      data: {
        userId: user.id,
        codeDigest: null,
        lastIssuedAt: issuedAt,
        expiresAt: new Date(issuedAt.getTime() + 900_000),
      },
    });
    const service = createCodeService([7]);
    service.digest = () => Promise.resolve("a".repeat(65));

    const result = await new PasswordResetRepositoryImpl(
      postgres.prismaService,
      service,
      logger
    ).issue(user.email);

    expect(result.isSuccess).toBe(false);
    expect(
      await postgres.prisma.passwordReset.findUniqueOrThrow({
        where: { userId: user.id },
      })
    ).toEqual(original);
  });

  it("serializes concurrent first emissions on the User lock", async () => {
    const user = await createUser("concurrent@example.com");
    let operations: ReturnType<PasswordResetRepositoryImpl["issue"]>[] = [];
    const repository = createRepository([7, 8]);

    await postgres.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`
        SELECT "id" FROM "User" WHERE "id" = ${user.id} FOR UPDATE
      `;
      operations = [repository.issue(user.email), repository.issue(user.email)];
      await waitForPasswordResetLock();
    });
    const results = await Promise.all(operations);

    expect(results.map((result) => result.getData().kind).sort()).toEqual([
      "issued",
      "not-issued",
    ]);
    expect(
      await postgres.prisma.passwordReset.count({ where: { userId: user.id } })
    ).toBe(1);
  });

  it("uses eligibility changed while waiting for the User lock", async () => {
    const user = await createUser("eligibility-wait@example.com");
    const repository = createRepository([7]);
    let operation: ReturnType<PasswordResetRepositoryImpl["issue"]> | undefined;

    await postgres.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`
        SELECT "id" FROM "User" WHERE "id" = ${user.id} FOR UPDATE
      `;
      operation = repository.issue(user.email);
      await waitForPasswordResetLock();
      await transaction.user.update({
        where: { id: user.id },
        data: { status: UserStatus.INACTIVE },
      });
    });

    const result = await operation;
    expect(result?.getData()).toEqual({ kind: "not-issued" });
    expect(await postgres.prisma.passwordReset.count()).toBe(0);
  });

  it("uses a database time read after waiting for the User lock", async () => {
    const user = await createUser("clock-wait@example.com");
    const repository = createRepository([7]);
    let operation: ReturnType<PasswordResetRepositoryImpl["issue"]> | undefined;
    let releasedAt: Date | undefined;

    await postgres.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`
        SELECT "id" FROM "User" WHERE "id" = ${user.id} FOR UPDATE
      `;
      operation = repository.issue(user.email);
      await waitForPasswordResetLock();
      const [clock] = await transaction.$queryRaw<Array<{ now: Date }>>`
        SELECT clock_timestamp() AS "now"
      `;
      releasedAt = clock?.now;
    });
    await operation;
    const reset = await postgres.prisma.passwordReset.findUniqueOrThrow({
      where: { userId: user.id },
    });

    expect(releasedAt).toBeDefined();
    expect(reset.lastIssuedAt.getTime()).toBeGreaterThanOrEqual(
      releasedAt?.getTime() ?? Number.POSITIVE_INFINITY
    );
  });

  it("serializes concurrent reissuances over an existing reset", async () => {
    const user = await createUser("reissue-concurrent@example.com");
    const issuedAt = new Date((await databaseClock()).getTime() - 61_000);
    await postgres.prisma.passwordReset.create({
      data: {
        userId: user.id,
        codeDigest: null,
        lastIssuedAt: issuedAt,
        expiresAt: new Date(issuedAt.getTime() + 900_000),
      },
    });
    const repository = createRepository([7, 8]);
    let operations: ReturnType<PasswordResetRepositoryImpl["issue"]>[] = [];

    await postgres.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`
        SELECT "id" FROM "User" WHERE "id" = ${user.id} FOR UPDATE
      `;
      operations = [repository.issue(user.email), repository.issue(user.email)];
      await waitForPasswordResetLock();
    });

    const results = await Promise.all(operations);
    expect(results.map((result) => result.getData().kind).sort()).toEqual([
      "issued",
      "not-issued",
    ]);
  });

  function createRepository(codes: number[]): PasswordResetRepositoryImpl {
    return new PasswordResetRepositoryImpl(
      postgres.prismaService,
      createCodeService(codes),
      logger
    );
  }

  function createCodeService(codes: number[]): PasswordResetCodeService {
    let index = 0;
    return new PasswordResetCodeService(
      {
        getSecret: async () => ({ secretValue: SECRET }) as never,
      } as Pick<SecretManagerService, "getSecret">,
      () => codes[Math.min(index++, codes.length - 1)] ?? 0
    );
  }

  function createUser(
    email: string,
    overrides: {
      status?: (typeof UserStatus)[keyof typeof UserStatus];
      verified?: boolean;
      failedLoginAttempts?: number;
    } = {}
  ) {
    return postgres.prisma.user.create({
      data: {
        email,
        phone: String(phoneNumber++),
        password: "hashed-password",
        status: overrides.status ?? UserStatus.ACTIVE,
        verified: overrides.verified ?? true,
        failedLoginAttempts: overrides.failedLoginAttempts ?? 0,
      },
    });
  }

  async function databaseClock(): Promise<Date> {
    const [row] = await postgres.prisma.$queryRaw<Array<{ now: Date }>>`
      SELECT clock_timestamp() AS "now"
    `;
    if (!row) {
      throw new Error("Database clock did not return a timestamp");
    }
    return row.now;
  }

  async function waitForPasswordResetLock(): Promise<void> {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const [row] = await postgres.prisma.$queryRaw<
        Array<{ waiting: boolean }>
      >`
        SELECT EXISTS (
          SELECT 1
          FROM pg_stat_activity
          WHERE pid <> pg_backend_pid()
            AND wait_event_type = 'Lock'
            AND query LIKE '%FROM "User"%FOR UPDATE%'
        ) AS "waiting"
      `;
      if (row?.waiting) {
        return;
      }
    }
    throw new Error(
      "Password reset issuance did not wait for the user row lock"
    );
  }
});
