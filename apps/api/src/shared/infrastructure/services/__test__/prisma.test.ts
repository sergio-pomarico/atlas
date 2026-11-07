import {
  type StartedPostgresTestDatabase,
  startPostgresTestDatabase,
} from "@helpers/test/postgres.ts";
import { afterAll, beforeAll, describe, expect, it, jest } from "@jest/globals";
import { PrismaService } from "@shared/infrastructure/services/prisma.ts";
import type { SecretManagerService } from "@shared/infrastructure/services/secret-manager.ts";

describe("PrismaService lifecycle", () => {
  let postgres: StartedPostgresTestDatabase;

  beforeAll(async () => {
    postgres = await startPostgresTestDatabase();
  }, 60_000);

  afterAll(async () => {
    await postgres?.stop();
  }, 60_000);

  it("does nothing before initialization", async () => {
    const service = new PrismaService({} as SecretManagerService);

    await expect(service.disconnect()).resolves.toBeUndefined();
    expect(() => service.getClient()).toThrow(
      "PrismaService has not been initialized."
    );
  });

  it("invalidates the client after disconnecting a separate real connection", async () => {
    const service = new PrismaService({
      getSecret: () => Promise.resolve({ secretValue: postgres.databaseUrl }),
    } as unknown as SecretManagerService);
    await service.init();

    await expect(service.disconnect()).resolves.toBeUndefined();
    expect(() => service.getClient()).toThrow(
      "PrismaService has not been initialized."
    );
  });

  it("retains the client when disconnecting fails", async () => {
    const service = new PrismaService({} as SecretManagerService);
    const client = {
      $disconnect: jest
        .fn<() => Promise<void>>()
        .mockRejectedValue(new Error("Prisma close failed.")),
    };
    (service as unknown as { client: unknown }).client = client;

    await expect(service.disconnect()).rejects.toThrow(
      "Unable to disconnect database."
    );
    expect(service.getClient()).toBe(client);
  });
});
