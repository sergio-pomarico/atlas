import {
  ipKey,
  seedRedisRelativeAdmissions,
} from "@helpers/test/redis-fixtures.ts";
import { describe, expect, it, jest } from "@jest/globals";
import request from "supertest";
import type { ForgotPasswordE2EContext } from "./harness.ts";
import { expectAccepted, post, route } from "./shared.ts";

export function registerHttpCases(
  getContext: () => ForgotPasswordE2EContext
): void {
  describe("http", () => {
    it("returns no-store 400 after consuming IP quota for invalid Zod input", async () => {
      getContext().addPrivacyCanaries("bad-email");
      const response = await getContext().track(
        request(getContext().app).post(route).send({ email: "bad-email" })
      );
      expect(response.status).toBe(400);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(getContext().observedIps.size).toBe(1);
      expect(getContext().rateLimiter.admitEmail).not.toHaveBeenCalled();
    });

    it("returns 429 with Retry-After before Zod when the observed IP quota is exhausted", async () => {
      const email = "ip-quota-probe-phase5@example.test";
      getContext().addPrivacyCanaries("invalid");
      await expectAccepted(await post(getContext(), email));
      const observedIp = [...getContext().observedIps][0];
      if (!observedIp) {
        throw new Error("The real IP middleware did not record req.ip.");
      }
      const key = ipKey("forgot", observedIp);
      getContext().keys.add(key);
      await getContext().redis.redisService.delete(key);
      await seedRedisRelativeAdmissions(
        getContext().redis.redisService,
        key,
        Array.from({ length: 20 }, (_, index) => 10_000 + index * 100),
        3_600_000
      );
      getContext().emails.splice(0);
      jest.clearAllMocks();

      const response = await getContext().track(
        request(getContext().app).post(route).send({ email: "invalid" })
      );
      expect(response.status).toBe(429);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.headers["retry-after"]).toBeDefined();
      expect(getContext().rateLimiter.admitEmail).not.toHaveBeenCalled();
      expect(getContext().passwordResetRepository.issue).not.toHaveBeenCalled();
    });

    it("preserves parser failures before no-store and IP admission", async () => {
      getContext().addPrivacyCanaries('{"email":', "x".repeat(128));
      const malformed = await getContext().track(
        request(getContext().app)
          .post(route)
          .set("Content-Type", "application/json")
          .send('{"email":')
      );
      expect(malformed.status).toBeGreaterThanOrEqual(400);
      expect(malformed.headers["cache-control"]).toBeUndefined();
      expect(getContext().observedIps.size).toBe(0);

      const oversized = await getContext().track(
        request(getContext().app)
          .post(route)
          .set("Content-Type", "application/json")
          .send(JSON.stringify({ padding: "x".repeat(102_400) }))
      );
      expect(oversized.status).toBeGreaterThanOrEqual(400);
      expect(oversized.headers["cache-control"]).toBeUndefined();
      expect(getContext().observedIps.size).toBe(0);
    });

    it("preserves the unsupported HEAD contract without admitting an IP", async () => {
      const response = await getContext().track(
        request(getContext().app).head(route)
      );
      expect(response.status).toBe(404);
      expect(getContext().observedIps.size).toBe(0);
      expect(getContext().rateLimiter.admitEmail).not.toHaveBeenCalled();
      expect(getContext().passwordResetRepository.issue).not.toHaveBeenCalled();
    });
  });
}
