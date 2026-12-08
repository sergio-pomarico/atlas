import { createHmac, randomUUID } from "node:crypto";
import type { RedisService } from "@shared/infrastructure/services/redis.ts";
export const TEST_PASSWORD_RESET_HMAC_KEY = "cd".repeat(32);

export async function removeKeys(
  redis: RedisService,
  keys: readonly string[]
): Promise<void> {
  await Promise.all(keys.map(async (key) => await redis.delete(key)));
}

export async function seedRedisRelativeAdmissions(
  redis: RedisService,
  key: string,
  offsetsMs: number[],
  ttlMs: number
): Promise<void> {
  await redis.eval(
    `
      local time = redis.call("TIME")
      local now = (tonumber(time[1]) * 1000) + math.floor(tonumber(time[2]) / 1000)
      local count = #ARGV / 2
      for index = 1, count do
        redis.call("ZADD", KEYS[1], now - tonumber(ARGV[index]), ARGV[index + count])
      end
      redis.call("PEXPIRE", KEYS[1], ${ttlMs})
      return 1
    `,
    [key],
    [...offsetsMs.map(String), ...offsetsMs.map(() => randomUUID())]
  );
}

function digest(label: string, value: string): string {
  return createHmac("sha256", Buffer.from(TEST_PASSWORD_RESET_HMAC_KEY, "hex"))
    .update(JSON.stringify([label, value]))
    .digest("hex");
}

export function emailKeys(email: string): readonly [string, string] {
  const identifier = digest("rate-limit/email/v1", email);
  return [
    `atlas:auth:password-reset:email:minute:${identifier}`,
    `atlas:auth:password-reset:email:hour:${identifier}`,
  ];
}

export function ipKey(action: "forgot" | "reset", ip: string): string {
  return `atlas:auth:password-reset:${action}:ip:${digest(
    "rate-limit/ip/v1",
    ip
  )}`;
}
