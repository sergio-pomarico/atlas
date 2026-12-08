import {
  emailKeys,
  removeKeys,
  seedRedisRelativeAdmissions,
} from "@helpers/test/redis-fixtures.ts";
import { describe, expect, it } from "@jest/globals";
import {
  codeFromHtml,
  type ForgotPasswordE2EContext,
  isSensitiveIn,
} from "./harness.ts";
import { expectAccepted, post, readReset } from "./shared.ts";

export function registerRatelimitCases(
  getContext: () => ForgotPasswordE2EContext
): void {
  describe("rate limit", () => {
    it("email quota denial uses the real observed Redis keys and skips repository and mailer", async () => {
      const email = "quota-denied-phase5@example.test";
      const keys = emailKeys(email);
      getContext().keys.add(keys[0]);
      getContext().keys.add(keys[1]);
      await removeKeys(getContext().redis.redisService, keys);
      await seedRedisRelativeAdmissions(
        getContext().redis.redisService,
        keys[0],
        [10_000],
        60_000
      );
      const user = await getContext().createUser({ email });

      const response = await post(getContext(), email);
      await expectAccepted(response);

      expect(getContext().emails).toHaveLength(0);
      expect(getContext().passwordResetRepository.issue).not.toHaveBeenCalled();
      expect(await readReset(getContext(), user.id)).toBeNull();
      expect(response.headers["retry-after"]).toBeUndefined();
      expect(
        await getContext().redis.redisService.eval(
          "return { redis.call('ZCARD', KEYS[1]), redis.call('ZCARD', KEYS[2]) }",
          [...keys],
          []
        )
      ).toEqual([1, 0]);
    });

    it("admits the fifth hourly event when four recent events exist and minute quota is empty", async () => {
      const email = "hourly-fifth-admitted-phase5@example.test";
      const user = await getContext().createUser({ email });
      const [minuteKey, hourKey] = emailKeys(email);
      getContext().keys.add(minuteKey);
      getContext().keys.add(hourKey);
      await removeKeys(getContext().redis.redisService, [minuteKey, hourKey]);
      await seedRedisRelativeAdmissions(
        getContext().redis.redisService,
        hourKey,
        [120_000, 180_000, 240_000, 300_000],
        3_600_000
      );

      const response = await post(getContext(), email);

      expectAccepted(response);
      expect(await readReset(getContext(), user.id)).not.toBeNull();
      expect(getContext().emails).toHaveLength(1);
      expect(
        isSensitiveIn(getContext().logs, [
          email,
          ...getContext().emails.flatMap((message) => [
            message.htmlBody,
            codeFromHtml(message.htmlBody),
          ]),
        ])
      ).toBe(false);
      expect(
        await getContext().redis.redisService.eval(
          "return { redis.call('ZCARD', KEYS[1]), redis.call('ZCARD', KEYS[2]) }",
          [minuteKey, hourKey],
          []
        )
      ).toEqual([1, 5]);
    });

    it("blocks the sixth hourly event without PostgreSQL or mailer effects", async () => {
      const email = "hourly-sixth-blocked-phase5@example.test";
      const [minuteKey, hourKey] = emailKeys(email);
      getContext().keys.add(minuteKey);
      getContext().keys.add(hourKey);
      await removeKeys(getContext().redis.redisService, [minuteKey, hourKey]);
      await seedRedisRelativeAdmissions(
        getContext().redis.redisService,
        hourKey,
        [120_000, 180_000, 240_000, 300_000, 360_000],
        3_600_000
      );

      const response = await post(getContext(), email);

      expectAccepted(response);
      expect(getContext().passwordResetRepository.issue).not.toHaveBeenCalled();
      expect(getContext().emails).toHaveLength(0);
      expect(
        await getContext().redis.redisService.eval(
          "return { redis.call('ZCARD', KEYS[1]), redis.call('ZCARD', KEYS[2]) }",
          [minuteKey, hourKey],
          []
        )
      ).toEqual([0, 5]);
    });
  });
}
