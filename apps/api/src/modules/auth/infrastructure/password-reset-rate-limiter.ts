import { createHmac, randomUUID } from "node:crypto";
import { parsePasswordResetHmacKey } from "@modules/auth/infrastructure/password-reset-code-service.ts";
import { Result } from "@shared/domain/result.ts";
import type { RedisService } from "@shared/infrastructure/services/redis.ts";
import type { SecretManagerService } from "@shared/infrastructure/services/secret-manager.ts";
import { inject, injectable } from "inversify";

const EVALUATION_TIMEOUT_MS = 250;
const FORGOT_IP_WINDOW_MS = 60 * 60 * 1000;
const RESET_IP_WINDOW_MS = 15 * 60 * 1000;
const EMAIL_MINUTE_WINDOW_MS = 60 * 1000;
const EMAIL_HOUR_WINDOW_MS = 60 * 60 * 1000;

const RATE_LIMIT_SCRIPT = `
local time = redis.call("TIME")
local now = (tonumber(time[1]) * 1000) + math.floor(tonumber(time[2]) / 1000)
local retryAfter = 0

for index, key in ipairs(KEYS) do
  local window = tonumber(ARGV[(index * 2)])
  local limit = tonumber(ARGV[(index * 2) + 1])
  redis.call("ZREMRANGEBYSCORE", key, 0, now - window)

  if redis.call("ZCARD", key) >= limit then
    local oldest = redis.call("ZRANGE", key, 0, 0, "WITHSCORES")
    local wait = math.ceil((tonumber(oldest[2]) + window - now) / 1000)
    retryAfter = math.max(retryAfter, math.max(1, wait))
  end
end

if retryAfter > 0 then
  return { 0, retryAfter }
end

for index, key in ipairs(KEYS) do
  local window = tonumber(ARGV[(index * 2)])
  redis.call("ZADD", key, now, ARGV[1])
  redis.call("PEXPIRE", key, window)
end

return { 1, 0 }
`;

export type Admission =
  | { allowed: true }
  | { allowed: false; retryAfterSeconds: number };

type RedisEvaluator = Pick<RedisService, "eval">;

export class RateLimiterError extends Error {
  constructor() {
    super("Password reset rate limiter is unavailable.");
    this.name = "RateLimiterError";
  }
}

interface Limit {
  key: string;
  windowMs: number;
  maximum: number;
}

@injectable()
export class PasswordResetRateLimiter {
  private readonly redisService: RedisEvaluator;
  private readonly secretManager: Pick<SecretManagerService, "getSecret">;
  private hmacKey: Buffer | undefined;
  private hmacKeyPromise: Promise<Buffer> | undefined;

  constructor(
    @inject("RedisService") redisService: RedisEvaluator,
    @inject("SecretManagerService")
    secretManager: Pick<SecretManagerService, "getSecret">
  ) {
    this.redisService = redisService;
    this.secretManager = secretManager;
  }

  async admitForgotIp(
    ip: string
  ): Promise<Result<Admission, RateLimiterError>> {
    return await this.admit((hmacKey) => [
      this.ipLimit("forgot", ip, FORGOT_IP_WINDOW_MS, 20, hmacKey),
    ]);
  }

  async admitResetIp(ip: string): Promise<Result<Admission, RateLimiterError>> {
    return await this.admit((hmacKey) => [
      this.ipLimit("reset", ip, RESET_IP_WINDOW_MS, 30, hmacKey),
    ]);
  }

  async admitEmail(
    email: string
  ): Promise<Result<Admission, RateLimiterError>> {
    return await this.admit((hmacKey) => {
      const digest = this.identifierDigest(
        "rate-limit/email/v1",
        email,
        hmacKey
      );
      return [
        {
          key: `atlas:auth:password-reset:email:minute:${digest}`,
          windowMs: EMAIL_MINUTE_WINDOW_MS,
          maximum: 1,
        },
        {
          key: `atlas:auth:password-reset:email:hour:${digest}`,
          windowMs: EMAIL_HOUR_WINDOW_MS,
          maximum: 5,
        },
      ];
    });
  }

  private ipLimit(
    action: "forgot" | "reset",
    ip: string,
    windowMs: number,
    maximum: number,
    hmacKey: Buffer
  ): Limit {
    const digest = this.identifierDigest("rate-limit/ip/v1", ip, hmacKey);
    return {
      key: `atlas:auth:password-reset:${action}:ip:${digest}`,
      windowMs,
      maximum,
    };
  }

  private identifierDigest(
    label: string,
    value: string,
    hmacKey: Buffer
  ): string {
    return createHmac("sha256", hmacKey)
      .update(JSON.stringify([label, value]))
      .digest("hex");
  }

  private async admit(
    limitsFor: (hmacKey: Buffer) => readonly Limit[]
  ): Promise<Result<Admission, RateLimiterError>> {
    try {
      const limits = limitsFor(await this.getHmacKeyWithinAdmissionBudget());
      const response = await this.evaluate(limits);
      const admission = this.parseResponse(response);
      return Result.success(admission);
    } catch {
      return Result.fail(new RateLimiterError());
    }
  }

  private async getHmacKeyWithinAdmissionBudget(): Promise<Buffer> {
    const lookup = this.getHmacKey();
    let timeout: NodeJS.Timeout | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new RateLimiterError()),
          EVALUATION_TIMEOUT_MS
        );
      });
      return await Promise.race([lookup, deadline]);
    } finally {
      if (timeout) {
        clearTimeout(timeout);
      }
    }
  }

  private async getHmacKey(): Promise<Buffer> {
    if (this.hmacKey) {
      return this.hmacKey;
    }

    if (!this.hmacKeyPromise) {
      this.hmacKeyPromise = this.secretManager
        .getSecret("PASSWORD_RESET_HMAC_KEY")
        .then(({ secretValue }) => {
          const hmacKey = parsePasswordResetHmacKey(secretValue);
          this.hmacKey = hmacKey;
          return hmacKey;
        })
        .catch(() => {
          this.hmacKeyPromise = undefined;
          throw new RateLimiterError();
        });
    }

    return await this.hmacKeyPromise;
  }

  private async evaluate(limits: readonly Limit[]): Promise<unknown> {
    const evaluation = this.redisService.eval(
      RATE_LIMIT_SCRIPT,
      limits.map(({ key }) => key),
      [
        randomUUID(),
        ...limits.flatMap(({ windowMs, maximum }) => [
          String(windowMs),
          String(maximum),
        ]),
      ]
    );
    // A timed-out Redis command can still reserve quota after this method fails closed.
    evaluation.catch(() => undefined);

    let timeout: NodeJS.Timeout | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new RateLimiterError()),
          EVALUATION_TIMEOUT_MS
        );
      });
      return await Promise.race([evaluation, deadline]);
    } finally {
      if (timeout) {
        clearTimeout(timeout);
      }
    }
  }

  private parseResponse(response: unknown): Admission {
    if (!Array.isArray(response) || response.length !== 2) {
      throw new RateLimiterError();
    }

    const [allowed, retryAfterSeconds] = response;
    if (allowed === 1 && retryAfterSeconds === 0) {
      return { allowed: true };
    }
    if (
      allowed === 0 &&
      typeof retryAfterSeconds === "number" &&
      Number.isInteger(retryAfterSeconds) &&
      retryAfterSeconds > 0
    ) {
      return { allowed: false, retryAfterSeconds };
    }
    throw new RateLimiterError();
  }
}
