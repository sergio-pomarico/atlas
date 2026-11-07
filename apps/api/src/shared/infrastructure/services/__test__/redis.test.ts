import {
  type StartedRedisTestService,
  startRedisTestService,
} from "@helpers/test/redis.ts";
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import type { Logger } from "@shared/infrastructure/services/logger.ts";
import {
  RedisService,
  RedisServiceError,
} from "@shared/infrastructure/services/redis.ts";
import type { SecretManagerService } from "@shared/infrastructure/services/secret-manager.ts";
import { GenericContainer } from "testcontainers";

interface CachedUser {
  id: string;
  email: string;
  permissions: string[];
}

function createRedisService(): RedisService {
  return new RedisService(
    {
      getSecret: () =>
        Promise.reject(
          new Error("The integration tests use explicit Redis URLs.")
        ),
    } as unknown as SecretManagerService,
    {
      error: () => undefined,
    } as unknown as Logger
  );
}

describe("RedisService integration", () => {
  let redis: StartedRedisTestService;

  beforeAll(async () => {
    redis = await startRedisTestService();
  }, 60_000);

  afterAll(async () => {
    await redis?.stop();
  }, 60_000);

  it("supports repeated connect calls and Redis commands", async () => {
    const service = createRedisService();

    try {
      await service.connect(redis.redisUrl);
      await service.connect(redis.redisUrl);
      await service.set("redis-service:repeated-connect", "connected");
      await expect(service.get("redis-service:repeated-connect")).resolves.toBe(
        "connected"
      );
    } finally {
      await service.disconnect();
    }
  });

  it("ignores repeated disconnects", async () => {
    const service = createRedisService();

    await service.connect(redis.redisUrl);
    await service.disconnect();
    await expect(service.disconnect()).resolves.toBeUndefined();
  });

  it("reconnects after closing with the original Redis URL", async () => {
    const service = createRedisService();

    try {
      await service.connect(redis.redisUrl);
      await service.disconnect();
      await service.connect("redis://127.0.0.1:1");
      await service.set("redis-service:reconnect", "reconnected");
      await expect(service.get("redis-service:reconnect")).resolves.toBe(
        "reconnected"
      );
    } finally {
      await service.disconnect();
    }
  });

  it("rejects Redis operations before connecting and after disconnecting", async () => {
    const service = createRedisService();

    await expect(service.get("redis-service:unavailable")).rejects.toThrow(
      "Unable to retrieve a Redis value."
    );
    await expect(
      service.set("redis-service:unavailable", "value")
    ).rejects.toThrow("Unable to store a Redis value.");

    await service.connect(redis.redisUrl);
    await service.disconnect();

    await expect(service.get("redis-service:unavailable")).rejects.toThrow(
      "Unable to retrieve a Redis value."
    );
    await expect(
      service.set("redis-service:unavailable", "value")
    ).rejects.toThrow("Unable to store a Redis value.");
  });

  it("recovers after a real authentication failure", async () => {
    const container = await new GenericContainer("redis:8")
      .withCommand([
        "redis-server",
        "--requirepass",
        "atlas-initial-test-password",
      ])
      .withExposedPorts(6379)
      .start();
    const url = `redis://:atlas-recovery-test-password@${container.getHost()}:${container.getMappedPort(6379)}`;
    const service = createRedisService();

    try {
      await expect(service.connect(url)).rejects.toThrow(
        "Unable to connect to Redis."
      );
      await expect(service.disconnect()).resolves.toBeUndefined();

      await expect(
        container.exec([
          "redis-cli",
          "-a",
          "atlas-initial-test-password",
          "CONFIG",
          "SET",
          "requirepass",
          "atlas-recovery-test-password",
        ])
      ).resolves.toEqual(expect.objectContaining({ exitCode: 0 }));
      await service.connect(url);
      await service.set("redis-service:recovery", "recovered");
      await expect(service.get("redis-service:recovery")).resolves.toBe(
        "recovered"
      );
    } finally {
      try {
        await service.disconnect();
      } finally {
        await container.stop();
      }
    }
  }, 60_000);

  it("stores and retrieves a string value", async () => {
    await redis.redisService.set("redis-service:string", "active");
    await expect(redis.redisService.get("redis-service:string")).resolves.toBe(
      "active"
    );
  });

  it("stores and retrieves number and boolean values as strings", async () => {
    await redis.redisService.set("redis-service:number", 42);
    await redis.redisService.set("redis-service:boolean", true);
    await expect(redis.redisService.get("redis-service:number")).resolves.toBe(
      "42"
    );
    await expect(redis.redisService.get("redis-service:boolean")).resolves.toBe(
      "true"
    );
  });

  it("stores and retrieves typed JSON values", async () => {
    const user: CachedUser = {
      id: "user-123",
      email: "user@example.com",
      permissions: ["users:read", "users:write"],
    };

    await redis.redisService.setJson("redis-service:user", user);
    await expect(
      redis.redisService.getJson<CachedUser>("redis-service:user")
    ).resolves.toEqual(user);
  });

  it("overwrites an existing key", async () => {
    await redis.redisService.set("redis-service:overwrite", "first");
    await redis.redisService.set("redis-service:overwrite", "second");
    await expect(
      redis.redisService.get("redis-service:overwrite")
    ).resolves.toBe("second");
  });

  it("deletes a single existing key", async () => {
    await redis.redisService.set("redis-service:delete", "value");
    await expect(
      redis.redisService.delete("redis-service:delete")
    ).resolves.toBe(true);
    await expect(
      redis.redisService.get("redis-service:delete")
    ).resolves.toBeNull();
  });

  it("returns false when deleting a missing key", async () => {
    await expect(
      redis.redisService.delete("redis-service:missing")
    ).resolves.toBe(false);
  });

  it("throws when reading a non JSON value as JSON", async () => {
    await redis.redisService.set("redis-service:invalid-json", "not-json");
    await expect(
      redis.redisService.getJson("redis-service:invalid-json")
    ).rejects.toBeInstanceOf(RedisServiceError);
    await expect(
      redis.redisService.getJson("redis-service:invalid-json")
    ).rejects.toThrow("Unable to parse a Redis JSON value.");
  });

  it("wraps circular JSON failures", async () => {
    const circular = {} as { self?: unknown };
    circular.self = circular;

    await expect(
      redis.redisService.setJson("redis-service:circular-json", circular)
    ).rejects.toThrow("Unable to store a Redis JSON value.");
  });

  it("expires keys using the provided TTL", async () => {
    await redis.redisService.set("redis-service:ttl", "short-lived", 1);
    await expect(redis.redisService.get("redis-service:ttl")).resolves.toBe(
      "short-lived"
    );
    await new Promise((resolve) => setTimeout(resolve, 2000));
    await expect(
      redis.redisService.get("redis-service:ttl")
    ).resolves.toBeNull();
  }, 15_000);

  it("evaluates Lua scripts with KEYS and ARGV", async () => {
    await expect(
      redis.redisService.eval(
        "return {KEYS[1], ARGV[1]}",
        ["redis-service:key"],
        ["argument"]
      )
    ).resolves.toEqual(["redis-service:key", "argument"]);
  });

  it("returns primitive and compound Lua results", async () => {
    await expect(redis.redisService.eval("return 42", [], [])).resolves.toBe(
      42
    );
    await expect(
      redis.redisService.eval("return {1, 'two'}", [], [])
    ).resolves.toEqual([1, "two"]);
  });

  it("rejects Lua errors without exposing script details", async () => {
    await expect(
      redis.redisService.eval(
        "return redis.error_reply('internal detail')",
        [],
        []
      )
    ).rejects.toEqual(
      expect.objectContaining({
        message: "Unable to evaluate a Redis script.",
        name: "RedisServiceError",
      })
    );
  });

  it("performs concurrent Lua increments", async () => {
    const key = "redis-service:concurrent-increment";
    await Promise.all(
      Array.from({ length: 20 }, () =>
        redis.redisService.eval("return redis.call('INCR', KEYS[1])", [key], [])
      )
    );
    await expect(redis.redisService.get(key)).resolves.toBe("20");
  });
});
