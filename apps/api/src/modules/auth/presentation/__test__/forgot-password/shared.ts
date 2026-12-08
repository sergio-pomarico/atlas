import { emailKeys } from "@helpers/test/redis-fixtures.ts";
import { expect } from "@jest/globals";
import request from "supertest";
import type { ForgotPasswordE2EContext } from "./harness.ts";
import { isSensitiveIn } from "./harness.ts";

export const route = "/api/auth/forgot-password";
const successBody = {
  status: "success",
  message:
    "If the account is eligible, you will receive a password reset email.",
};
const safeAuthEvents = new Set([
  "password_reset_issuance_failed",
  "password_reset_mail_failed",
  "password_reset_issuance_unexpected_failure",
  "password_reset_mail_unexpected_failure",
]);

export function assertNoSensitiveLogs(context: ForgotPasswordE2EContext) {
  const canaries = [...context.privacyCanaries, ...context.keys];
  expect(isSensitiveIn(context.logs, canaries)).toBe(false);
  expect(
    context.logs.every(
      ([event]) =>
        typeof event !== "string" ||
        !event.startsWith("password_reset_") ||
        safeAuthEvents.has(event)
    )
  ).toBe(true);
}

export function post(context: ForgotPasswordE2EContext, email: string) {
  context.addPrivacyCanaries(email);
  return context.track(request(context.app).post(route).send({ email }));
}

export function expectAccepted(response: {
  status: number;
  body: unknown;
  headers: Record<string, unknown>;
}) {
  expect(response.status).toBe(202);
  expect(response.body).toEqual(successBody);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.headers["set-cookie"]).toBeUndefined();
}

export async function readReset(
  context: ForgotPasswordE2EContext,
  userId: string
) {
  const reset = await context.postgres.prisma.passwordReset.findUnique({
    where: { userId },
  });
  if (reset?.codeDigest) {
    context.addPrivacyCanaries(reset.codeDigest);
  }
  return reset;
}

export async function readEmailCounts(
  context: ForgotPasswordE2EContext,
  email: string
) {
  return (await context.redis.redisService.eval(
    "return { redis.call('ZCARD', KEYS[1]), redis.call('ZCARD', KEYS[2]) }",
    [...emailKeys(email)],
    []
  )) as number[];
}
