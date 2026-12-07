import { describe, expect, it, jest } from "@jest/globals";
import { ForgotPasswordUseCase } from "@modules/auth/application/forgot-password-usecase.ts";
import AuthenticationError from "@modules/auth/domain/error/index.ts";
import { Result } from "@shared/domain/result.ts";
import type { Logger } from "@shared/infrastructure/services/logger.ts";

const email = "Exact.Case@example.com";
const code = "00123456";

function createHarness(
  admission: () => Promise<
    ReturnType<typeof Result.success> | ReturnType<typeof Result.fail>
  > = async () => Result.success({ allowed: true }),
  issuance: () => Promise<
    ReturnType<typeof Result.success> | ReturnType<typeof Result.fail>
  > = async () => Result.success({ kind: "issued", code }),
  sending: () => Promise<
    ReturnType<typeof Result.success> | ReturnType<typeof Result.fail>
  > = async () => Result.success(undefined)
) {
  const admitEmail = jest.fn<(email: string) => Promise<unknown>>(
    admission as (email: string) => Promise<unknown>
  );
  const issue = jest.fn<(email: string) => Promise<unknown>>(
    issuance as (email: string) => Promise<unknown>
  );
  const send = jest.fn<(email: string, code: string) => Promise<unknown>>(
    sending as (email: string, code: string) => Promise<unknown>
  );
  const error = jest.fn();
  const useCase = new ForgotPasswordUseCase(
    { admitEmail } as never,
    { issue } as never,
    { send } as never,
    { error } as unknown as Logger
  );
  return { useCase, admitEmail, issue, send, error };
}

describe("ForgotPasswordUseCase", () => {
  it("admits email, issues, then mails without exposing the code", async () => {
    const harness = createHarness();
    const result = await harness.useCase.run({ email });

    expect(result.isSuccess).toBe(true);
    expect(harness.admitEmail).toHaveBeenCalledWith(email);
    expect(harness.issue).toHaveBeenCalledWith(email);
    expect(harness.send).toHaveBeenCalledWith(email, code);
    expect(harness.admitEmail.mock.invocationCallOrder[0]).toBeLessThan(
      harness.issue.mock.invocationCallOrder[0] as number
    );
    expect(harness.issue.mock.invocationCallOrder[0]).toBeLessThan(
      harness.send.mock.invocationCallOrder[0] as number
    );
    expect(result).not.toHaveProperty("code");
    expect(harness.error).not.toHaveBeenCalled();
  });

  it("silently succeeds on email quota denial", async () => {
    const harness = createHarness(async () =>
      Result.success({ allowed: false, retryAfterSeconds: 60 })
    );
    expect((await harness.useCase.run({ email })).isSuccess).toBe(true);
    expect(harness.issue).not.toHaveBeenCalled();
    expect(harness.send).not.toHaveBeenCalled();
  });

  it.each([
    [
      "admission failure result",
      async () => Result.fail(new Error("private limiter detail")),
    ],
    [
      "synchronous admission throw",
      () => {
        throw new Error("private limiter detail");
      },
    ],
    [
      "asynchronous admission rejection",
      async () => await Promise.reject(new Error("private limiter detail")),
    ],
  ])("%s returns the static 503", async (_name, admission) => {
    const harness = createHarness(admission as never);
    const result = await harness.useCase.run({ email });
    expect(result.isSuccess).toBe(false);
    expect(result.getError()).toMatchObject({
      statusCode: 503,
      message: "Password reset service unavailable",
    });
    expect(harness.issue).not.toHaveBeenCalled();
  });

  it("silently succeeds for expected issue failure and not-issued outcomes", async () => {
    const failedIssue = createHarness(undefined, async () =>
      Result.fail(AuthenticationError.passwordResetIssuanceFailed())
    );
    expect((await failedIssue.useCase.run({ email })).isSuccess).toBe(true);
    expect(failedIssue.send).not.toHaveBeenCalled();

    const notIssued = createHarness(undefined, async () =>
      Result.success({ kind: "not-issued" })
    );
    expect((await notIssued.useCase.run({ email })).isSuccess).toBe(true);
    expect(notIssued.send).not.toHaveBeenCalled();
  });

  it.each([
    [
      "sync throw",
      () => {
        throw new Error("private issue detail");
      },
    ],
    [
      "async rejection",
      async () => {
        await Promise.reject(new Error("private issue detail"));
      },
    ],
  ])("hides an unexpected issue %s with one static log", async (_name, issue) => {
    const harness = createHarness(undefined, issue as never);
    expect((await harness.useCase.run({ email })).isSuccess).toBe(true);
    expect(harness.error).toHaveBeenCalledTimes(1);
    expect(harness.error).toHaveBeenCalledWith(
      "password_reset_issuance_unexpected_failure"
    );
    expect(harness.send).not.toHaveBeenCalled();
  });

  it("does not duplicate expected mailer failure logging", async () => {
    const harness = createHarness(undefined, undefined, async () =>
      Result.fail(new Error("mailer already logged"))
    );
    expect((await harness.useCase.run({ email })).isSuccess).toBe(true);
    expect(harness.error).not.toHaveBeenCalled();
  });

  it.each([
    [
      "sync throw",
      () => {
        throw new Error("private mail detail");
      },
    ],
    [
      "async rejection",
      async () => {
        await Promise.reject(new Error("private mail detail"));
      },
    ],
  ])("hides unexpected mailer %s with one static log", async (_name, send) => {
    const harness = createHarness(undefined, undefined, send as never);
    expect((await harness.useCase.run({ email })).isSuccess).toBe(true);
    expect(harness.error).toHaveBeenCalledTimes(1);
    expect(harness.error).toHaveBeenCalledWith(
      "password_reset_mail_unexpected_failure"
    );
  });
});
