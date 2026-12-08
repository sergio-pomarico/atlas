import {
  ipKey,
  TEST_PASSWORD_RESET_HMAC_KEY,
} from "@helpers/test/redis-fixtures.ts";
import { describe, expect, it, jest } from "@jest/globals";
import {
  codeFromHtml,
  type ForgotPasswordE2EContext,
  isSensitiveIn,
} from "./harness.ts";
import {
  assertNoSensitiveLogs,
  expectAccepted,
  post,
  readEmailCounts,
  readReset,
} from "./shared.ts";

export function registerFailuresCases(
  getContext: () => ForgotPasswordE2EContext
): void {
  describe("failures", () => {
    it("preserves the existing 500 behavior for an unexpected IP limiter throw", async () => {
      const email = "ip-throw-phase5@example.test";
      getContext().setAdmissionFault(
        "ip",
        new Error(`private IP throw ${email}`)
      );
      try {
        const response = await post(getContext(), email);
        expect(response.status).toBe(500);
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(getContext().rateLimiter.admitEmail).not.toHaveBeenCalled();
        expect(
          getContext().passwordResetRepository.issue
        ).not.toHaveBeenCalled();
        expect(getContext().emails).toHaveLength(0);
        expect(
          isSensitiveIn(getContext().logs, [email, "private IP throw"])
        ).toBe(false);
      } finally {
        getContext().setAdmissionFault("ip", undefined);
      }

      const laterEmail = "ip-wrapper-remains-phase5@example.test";
      const laterUser = await getContext().createUser({ email: laterEmail });
      await expectAccepted(await post(getContext(), laterEmail));
      const observedIp = [...getContext().observedIps][0];
      if (!observedIp) {
        throw new Error(
          "The permanent IP wrapper did not record the later IP."
        );
      }
      const observedKey = ipKey("forgot", observedIp);
      expect(getContext().keys.has(observedKey)).toBe(true);
      expect(await readReset(getContext(), laterUser.id)).not.toBeNull();
      await getContext().reset(() => assertNoSensitiveLogs(getContext()));
      expect(
        await getContext().redis.redisService.eval(
          "return redis.call('ZCARD', KEYS[1])",
          [observedKey],
          []
        )
      ).toBe(0);
    });

    it.each([
      "false",
      "throw",
    ] as const)("keeps the committed emission and quota after email transport %s", async (mode) => {
      const email = `transport-${mode}-phase5@example.test`;
      getContext().addPrivacyCanaries("private test transport failure");
      const user = await getContext().createUser({ email });
      const sessionsBefore =
        await getContext().postgres.prisma.session.findMany({
          where: { userId: user.id },
        });
      getContext().transport.mode = mode;
      const response = await post(getContext(), email);

      await expectAccepted(response);
      expect(await readReset(getContext(), user.id)).not.toBeNull();
      expect(getContext().emails).toHaveLength(1);
      expect(
        getContext().logs.some(
          ([event]) => event === "password_reset_mail_failed"
        )
      ).toBe(true);
      expect(
        getContext().logs.every(
          (args) =>
            typeof args[0] === "string" &&
            new Set([
              "password_reset_mail_failed",
              "password_reset_issuance_failed",
              "password_reset_issuance_unexpected_failure",
              "password_reset_mail_unexpected_failure",
            ]).has(args[0])
        )
      ).toBe(true);
      const capturedEmail = getContext().emails[0];
      if (!capturedEmail) {
        throw new Error("Expected the transport to capture a test email.");
      }
      expect(
        isSensitiveIn(getContext().logs, [
          email,
          codeFromHtml(capturedEmail.htmlBody),
          capturedEmail.htmlBody,
          TEST_PASSWORD_RESET_HMAC_KEY,
        ])
      ).toBe(false);
      expect(await readEmailCounts(getContext(), email)).toEqual([1, 1]);
      expect(
        await getContext().postgres.prisma.user.findUniqueOrThrow({
          where: { id: user.id },
        })
      ).toEqual(user);
      expect(
        await getContext().postgres.prisma.session.findMany({
          where: { userId: user.id },
        })
      ).toEqual(sessionsBefore);
    });

    it("hides a controlled PostgreSQL transaction failure without refunding email quota", async () => {
      const email = "postgres-fault-phase5@example.test";
      const user = await getContext().createUser({ email });
      const sessionsBefore =
        await getContext().postgres.prisma.session.findMany({
          where: { userId: user.id },
        });
      const transaction = jest
        .spyOn(getContext().postgres.prisma, "$transaction")
        .mockRejectedValueOnce(new Error("private transaction fault fixture"));
      getContext().addPrivacyCanaries(
        "private transaction fault fixture",
        "SELECT",
        "UPDATE",
        "INSERT"
      );
      try {
        const response = await post(getContext(), email);
        await expectAccepted(response);
        expect(await readReset(getContext(), user.id)).toBeNull();
        expect(getContext().emails).toHaveLength(0);
        expect(await readEmailCounts(getContext(), email)).toEqual([1, 1]);
        expect(
          await getContext().postgres.prisma.user.findUniqueOrThrow({
            where: { id: user.id },
          })
        ).toEqual(user);
        expect(
          await getContext().postgres.prisma.session.findMany({
            where: { userId: user.id },
          })
        ).toEqual(sessionsBefore);
        expect(
          isSensitiveIn(getContext().logs, [
            email,
            "private transaction fault fixture",
            TEST_PASSWORD_RESET_HMAC_KEY,
          ])
        ).toBe(false);
      } finally {
        transaction.mockRestore();
      }
    });

    it("fails closed for IP Redis errors and never reaches email admission", async () => {
      getContext().addPrivacyCanaries("private IP Redis fixture fault");
      const evalRedis = getContext().redis.redisService.eval.bind(
        getContext().redis.redisService
      );
      let calls = 0;
      const fault = jest
        .spyOn(getContext().redis.redisService, "eval")
        .mockImplementation(async (...args) => {
          calls += 1;
          if (calls === 1) {
            throw new Error("private IP Redis fixture fault");
          }
          return await evalRedis(...args);
        });
      try {
        const response = await post(
          getContext(),
          "ip-redis-fault-phase5@example.test"
        );
        expect(response.status).toBe(503);
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(getContext().rateLimiter.admitEmail).not.toHaveBeenCalled();
        expect(
          getContext().passwordResetRepository.issue
        ).not.toHaveBeenCalled();
      } finally {
        fault.mockRestore();
      }
    });

    it("fails closed for email Redis throw without reaching PostgreSQL or mail", async () => {
      getContext().addPrivacyCanaries("private email Redis fixture fault");
      const evalRedis = getContext().redis.redisService.eval.bind(
        getContext().redis.redisService
      );
      let calls = 0;
      const fault = jest
        .spyOn(getContext().redis.redisService, "eval")
        .mockImplementation(async (...args) => {
          calls += 1;
          if (calls === 2) {
            throw new Error("private email Redis fixture fault");
          }
          return await evalRedis(...args);
        });
      try {
        const response = await post(
          getContext(),
          "email-redis-fault-phase5@example.test"
        );
        expect(response.status).toBe(503);
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(
          getContext().passwordResetRepository.issue
        ).not.toHaveBeenCalled();
        expect(getContext().emails).toHaveLength(0);
      } finally {
        fault.mockRestore();
      }
    });

    it("keeps an unexpected email-admission throw distinct and restores suite instrumentation", async () => {
      const email = "email-admission-throw-phase5@example.test";
      getContext().setAdmissionFault(
        "email",
        new Error(`private email admission throw ${email}`)
      );
      try {
        const response = await post(getContext(), email);
        expect(response.status).toBe(503);
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(
          getContext().passwordResetRepository.issue
        ).not.toHaveBeenCalled();
        expect(getContext().emails).toHaveLength(0);
        expect(
          isSensitiveIn(getContext().logs, [
            email,
            "private email admission throw",
          ])
        ).toBe(false);
      } finally {
        getContext().setAdmissionFault("email", undefined);
      }

      const nextEmail = "email-wrapper-remains-phase5@example.test";
      const user = await getContext().createUser({ email: nextEmail });
      await expectAccepted(await post(getContext(), nextEmail));
      expect(getContext().passwordResetRepository.issue).toHaveBeenCalled();
      expect(await readReset(getContext(), user.id)).not.toBeNull();
    });
  });
}
