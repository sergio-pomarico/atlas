import { createHmac } from "node:crypto";
import {
  type StartedRedisTestService,
  startRedisTestService,
} from "@helpers/test/redis.ts";
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import {
  PasswordResetRateLimiter,
  RateLimiterError,
} from "@modules/auth/infrastructure/password-reset-rate-limiter.ts";
import type { Logger } from "@shared/infrastructure/services/logger.ts";
import { RedisService } from "@shared/infrastructure/services/redis.ts";
import type { SecretManagerService } from "@shared/infrastructure/services/secret-manager.ts";

const SECRET = "cd".repeat(32);

function digest(label: string, value: string): string {
  return createHmac("sha256", Buffer.from(SECRET, "hex"))
    .update(JSON.stringify([label, value]))
    .digest("hex");
}

function createRedisService(): RedisService {
  return new RedisService(
    {} as SecretManagerService,
    { error: () => undefined } as unknown as Logger
  );
}

function createLimiter(
  redis: RedisService,
  secretManager: Pick<SecretManagerService, "getSecret"> = {
    getSecret: async () => ({ secretValue: SECRET }) as never,
  }
): PasswordResetRateLimiter {
  return new PasswordResetRateLimiter(redis, secretManager);
}

function emailKeys(email: string): readonly [string, string] {
  const identifier = digest("rate-limit/email/v1", email);
  return [
    `atlas:auth:password-reset:email:minute:${identifier}`,
    `atlas:auth:password-reset:email:hour:${identifier}`,
  ];
}

function ipKey(action: "forgot" | "reset", ip: string): string {
  return `atlas:auth:password-reset:${action}:ip:${digest("rate-limit/ip/v1", ip)}`;
}

async function removeKeys(
  redis: RedisService,
  keys: readonly string[]
): Promise<void> {
  await Promise.all(keys.map(async (key) => await redis.delete(key)));
}

async function seedRedisRelativeAdmissions(
  redis: RedisService,
  key: string,
  offsetsMs: number[],
  ttlMs: number
): Promise<void> {
  await redis.eval(
    `
      local time = redis.call("TIME")
      local now = (tonumber(time[1]) * 1000) + math.floor(tonumber(time[2]) / 1000)
      for index, offset in ipairs(ARGV) do
        redis.call("ZADD", KEYS[1], now - tonumber(offset), "seed-" .. index)
      end
      redis.call("PEXPIRE", KEYS[1], ${ttlMs})
      return 1
    `,
    [key],
    offsetsMs.map(String)
  );
}

describe("PasswordResetRateLimiter integration", () => {
  let redis: StartedRedisTestService;

  beforeAll(async () => {
    redis = await startRedisTestService();
  }, 60_000);

  afterAll(async () => {
    await redis?.stop();
  }, 60_000);

  it("enforces the forgot and reset IP thresholds", async () => {
    const limiter = createLimiter(redis.redisService);
    const forgotIp = "198.51.100.21";
    const resetIp = "198.51.100.31";
    await removeKeys(redis.redisService, [
      ipKey("forgot", forgotIp),
      ipKey("reset", resetIp),
    ]);

    for (let index = 0; index < 20; index += 1) {
      expect((await limiter.admitForgotIp(forgotIp)).getData()).toEqual({
        allowed: true,
      });
    }
    expect((await limiter.admitForgotIp(forgotIp)).getData().allowed).toBe(
      false
    );

    for (let index = 0; index < 30; index += 1) {
      expect((await limiter.admitResetIp(resetIp)).getData()).toEqual({
        allowed: true,
      });
    }
    expect((await limiter.admitResetIp(resetIp)).getData().allowed).toBe(false);
  });

  it("enforces the hourly email limit with Redis-relative historic admissions", async () => {
    const limiter = createLimiter(redis.redisService);
    const email = "hourly@example.test";
    const [minuteKey, hourKey] = emailKeys(email);
    await removeKeys(redis.redisService, [minuteKey, hourKey]);
    await seedRedisRelativeAdmissions(
      redis.redisService,
      hourKey,
      [120_000, 180_000, 240_000, 300_000, 360_000],
      60 * 60 * 1000
    );

    const admission = await limiter.admitEmail(email);

    expect(admission.getData().allowed).toBe(false);
    await removeKeys(redis.redisService, [minuteKey, hourKey]);
  });

  it("does not consume hourly quota when a minute cooldown rejects", async () => {
    const limiter = createLimiter(redis.redisService);
    const email = "cooldown@example.test";
    const [minuteKey, hourKey] = emailKeys(email);
    await removeKeys(redis.redisService, [minuteKey, hourKey]);
    await seedRedisRelativeAdmissions(
      redis.redisService,
      hourKey,
      [120_000, 180_000, 240_000, 300_000],
      60 * 60 * 1000
    );

    expect((await limiter.admitEmail(email)).getData()).toEqual({
      allowed: true,
    });
    expect((await limiter.admitEmail(email)).getData().allowed).toBe(false);
    await redis.redisService.delete(minuteKey);
    expect((await limiter.admitEmail(email)).getData().allowed).toBe(false);
    await removeKeys(redis.redisService, [minuteKey, hourKey]);
  });

  it("prunes an admission at the window boundary", async () => {
    const limiter = createLimiter(redis.redisService);
    const email = "boundary@example.test";
    const [minuteKey, hourKey] = emailKeys(email);
    await removeKeys(redis.redisService, [minuteKey, hourKey]);
    await seedRedisRelativeAdmissions(
      redis.redisService,
      minuteKey,
      [60_000],
      60 * 1000
    );

    expect((await limiter.admitEmail(email)).getData()).toEqual({
      allowed: true,
    });
    await removeKeys(redis.redisService, [minuteKey, hourKey]);
  });

  it("shares atomic email and IP quotas across concurrent calls and connections", async () => {
    const secondRedis = createRedisService();
    await secondRedis.connect(redis.redisUrl);
    try {
      const first = createLimiter(redis.redisService);
      const second = createLimiter(secondRedis);
      const email = "concurrent@example.test";
      const ip = "203.0.113.77";
      await removeKeys(redis.redisService, [
        ...emailKeys(email),
        ipKey("forgot", ip),
      ]);

      const emailResults = await Promise.all([
        first.admitEmail(email),
        second.admitEmail(email),
      ]);
      expect(
        emailResults.filter((result) => result.getData().allowed)
      ).toHaveLength(1);

      const ipResults = await Promise.all(
        Array.from({ length: 21 }, async (_, index) =>
          (index % 2 === 0 ? first : second).admitForgotIp(ip)
        )
      );
      expect(
        ipResults.filter((result) => result.getData().allowed)
      ).toHaveLength(20);
      await removeKeys(redis.redisService, [
        ...emailKeys(email),
        ipKey("forgot", ip),
      ]);
    } finally {
      await secondRedis.disconnect();
    }
  });

  it("fails closed when a dedicated Redis connection is unavailable", async () => {
    const unavailableRedis = createRedisService();
    await unavailableRedis.connect(redis.redisUrl);
    const limiter = createLimiter(unavailableRedis);

    try {
      await unavailableRedis.disconnect();

      const admission = await limiter.admitForgotIp("192.0.2.1");

      expect(admission.isSuccess).toBe(false);
      expect(admission.getError()).toBeInstanceOf(RateLimiterError);
    } finally {
      await unavailableRedis.disconnect();
    }
  });

  it("caches concurrent secret lookups while admitting through Redis", async () => {
    let lookupCount = 0;
    const limiter = createLimiter(redis.redisService, {
      getSecret: () => {
        lookupCount += 1;
        return Promise.resolve({ secretValue: SECRET } as never);
      },
    });
    const forgotIp = "192.0.2.3";
    const resetIp = "192.0.2.4";
    await removeKeys(redis.redisService, [
      ipKey("forgot", forgotIp),
      ipKey("reset", resetIp),
    ]);

    try {
      const admissions = await Promise.all([
        limiter.admitForgotIp(forgotIp),
        limiter.admitResetIp(resetIp),
      ]);

      expect(admissions.map((admission) => admission.getData())).toEqual([
        { allowed: true },
        { allowed: true },
      ]);
      expect(lookupCount).toBe(1);
    } finally {
      await removeKeys(redis.redisService, [
        ipKey("forgot", forgotIp),
        ipKey("reset", resetIp),
      ]);
    }
  });

  it("does not consume Redis quota when secret retrieval is unavailable or invalid", async () => {
    const ip = "192.0.2.5";
    const key = ipKey("forgot", ip);
    const unavailable = createLimiter(redis.redisService, {
      getSecret: () => Promise.reject(new Error("secret unavailable")),
    });
    const invalid = createLimiter(redis.redisService, {
      getSecret: async () => ({ secretValue: "invalid" }) as never,
    });
    const valid = createLimiter(redis.redisService);
    await removeKeys(redis.redisService, [key]);

    try {
      await expect(unavailable.admitForgotIp(ip)).resolves.toMatchObject({
        isSuccess: false,
      });
      await expect(invalid.admitForgotIp(ip)).resolves.toMatchObject({
        isSuccess: false,
      });
      expect(
        await redis.redisService.eval(
          "return redis.call('ZCARD', KEYS[1])",
          [key],
          []
        )
      ).toBe(0);
      expect((await valid.admitForgotIp(ip)).getData()).toEqual({
        allowed: true,
      });
    } finally {
      await removeKeys(redis.redisService, [key]);
    }
  });

  it("does not extend a key expiry after a rejection", async () => {
    const limiter = createLimiter(redis.redisService);
    const email = "expiry@example.test";
    const [minuteKey, hourKey] = emailKeys(email);
    await removeKeys(redis.redisService, [minuteKey, hourKey]);
    await limiter.admitEmail(email);
    const before = await redis.redisService.eval(
      "return redis.call('PTTL', KEYS[1])",
      [minuteKey],
      []
    );
    await limiter.admitEmail(email);
    const after = await redis.redisService.eval(
      "return redis.call('PTTL', KEYS[1])",
      [minuteKey],
      []
    );

    expect(typeof before).toBe("number");
    expect(typeof after).toBe("number");
    expect(after as number).toBeLessThanOrEqual(before as number);
    await removeKeys(redis.redisService, [minuteKey, hourKey]);
  });
});
