import { createHmac } from "node:crypto";
import { forgotPasswordSchema } from "@atlas/schemas/lib/auth/forgot-password.ts";
import {
  type StartedRedisTestService,
  startRedisTestService,
} from "@helpers/test/redis.ts";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
} from "@jest/globals";
import { PasswordResetRateLimiter } from "@modules/auth/infrastructure/password-reset-rate-limiter.ts";
import errorMiddleware from "@shared/infrastructure/middlewares/error.ts";
import { noStore } from "@shared/infrastructure/middlewares/no-store.ts";
import {
  type AdmitIp,
  rateLimitByIp,
} from "@shared/infrastructure/middlewares/rate-limit-by-ip.ts";
import { schemaValidation } from "@shared/infrastructure/middlewares/validation.ts";
import type { Logger } from "@shared/infrastructure/services/logger.ts";
import { RedisService } from "@shared/infrastructure/services/redis.ts";
import type { SecretManagerService } from "@shared/infrastructure/services/secret-manager.ts";
import express from "express";
import request from "supertest";

const TEST_KEY = "ab".repeat(32);

function forgotIpKey(ip: string): string {
  const digest = createHmac("sha256", Buffer.from(TEST_KEY, "hex"))
    .update(JSON.stringify(["rate-limit/ip/v1", ip]))
    .digest("hex");
  return `atlas:auth:password-reset:forgot:ip:${digest}`;
}

function createRedisService(): RedisService {
  return new RedisService(
    {} as SecretManagerService,
    { error: () => undefined } as unknown as Logger
  );
}

function createContractApp(admit: AdmitIp) {
  const app = express();
  app.use(express.json());
  app.post(
    "/api/auth/forgot-password",
    noStore,
    rateLimitByIp(admit),
    schemaValidation(forgotPasswordSchema),
    (_req, res) => res.status(204).end()
  );
  app.use(errorMiddleware);
  return app;
}

describe("forgot-password IP rate limit HTTP integration", () => {
  let redis: StartedRedisTestService;
  let capturedIps: string[] = [];

  beforeAll(async () => {
    redis = await startRedisTestService();
  }, 60_000);

  afterEach(async () => {
    if (!redis) {
      return;
    }
    await Promise.all(
      capturedIps.map(
        async (ip) => await redis.redisService.delete(forgotIpKey(ip))
      )
    );
  });

  afterAll(async () => {
    await redis?.stop();
  }, 60_000);

  function createAppWithLimiter() {
    capturedIps = [];
    const limiter = new PasswordResetRateLimiter(redis.redisService, {
      getSecret: async () => ({ secretValue: TEST_KEY }) as never,
    });
    return createContractApp(async (ip) => {
      capturedIps.push(ip);
      return await limiter.admitForgotIp(ip);
    });
  }

  it("allows 20 valid requests and rejects the 21st", async () => {
    const app = createAppWithLimiter();

    for (let index = 0; index < 20; index += 1) {
      await expect(
        request(app)
          .post("/api/auth/forgot-password")
          .send({ email: `valid-${index}@example.com` })
      ).resolves.toMatchObject({ status: 204 });
    }
    const response = await request(app)
      .post("/api/auth/forgot-password")
      .send({ email: "over-limit@example.com" });

    expect(response.status).toBe(429);
    expect(Number(response.headers["retry-after"])).toBeGreaterThan(0);
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("consumes quota before Zod rejects the payload", async () => {
    const app = createAppWithLimiter();

    for (let index = 0; index < 20; index += 1) {
      await expect(
        request(app)
          .post("/api/auth/forgot-password")
          .send({ email: "invalid" })
      ).resolves.toMatchObject({ status: 400 });
    }
    const response = await request(app)
      .post("/api/auth/forgot-password")
      .send({ email: "invalid" });

    expect(response.status).toBe(429);
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("does not use X-Forwarded-For to create a new quota", async () => {
    const app = createAppWithLimiter();

    for (let index = 0; index < 20; index += 1) {
      await expect(
        request(app)
          .post("/api/auth/forgot-password")
          .set("X-Forwarded-For", `203.0.113.${index}`)
          .send({ email: `forwarded-${index}@example.com` })
      ).resolves.toMatchObject({ status: 204 });
    }
    const response = await request(app)
      .post("/api/auth/forgot-password")
      .set("X-Forwarded-For", "198.51.100.1")
      .send({ email: "forwarded-over-limit@example.com" });

    expect(response.status).toBe(429);
    expect(new Set(capturedIps).size).toBe(1);
  });

  it("returns 503 without reaching the sentinel when Redis is unavailable", async () => {
    capturedIps = [];
    const unavailableRedis = createRedisService();
    await unavailableRedis.connect(redis.redisUrl);
    const limiter = new PasswordResetRateLimiter(unavailableRedis, {
      getSecret: async () => ({ secretValue: TEST_KEY }) as never,
    });
    const admit = async (ip: string) => {
      capturedIps.push(ip);
      return await limiter.admitForgotIp(ip);
    };
    const app = createContractApp(admit);

    try {
      await unavailableRedis.disconnect();
      const response = await request(app)
        .post("/api/auth/forgot-password")
        .send({ email: "valid@example.com" });

      expect(response.status).toBe(503);
      expect(response.headers["cache-control"]).toBe("no-store");
    } finally {
      await unavailableRedis.disconnect();
    }
  });
});
