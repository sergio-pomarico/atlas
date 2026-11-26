import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import type { EmailService } from "@shared/infrastructure/services/email.ts";
import type { Logger } from "@shared/infrastructure/services/logger.ts";

const mockRender = jest.fn<(input: { code: string }) => Promise<string>>();
jest.unstable_mockModule("@atlas/email-templates", () => ({
  renderPasswordResetEmail: mockRender,
}));

const create = async (
  sendImplementation: EmailService["send"] = async () => true
) => {
  const send = jest.fn<EmailService["send"]>(sendImplementation);
  const error = jest.fn<Logger["error"]>();
  const module = await import(
    "@modules/auth/infrastructure/password-reset-mailer.ts"
  );
  return {
    mailer: new module.PasswordResetMailer(
      { send } as unknown as EmailService,
      { error } as unknown as Logger
    ),
    send,
    error,
  };
};

describe("PasswordResetMailer failure paths", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRender.mockResolvedValue("<p>00123456</p>");
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("rejects invalid codes before rendering or sending", async () => {
    const { mailer, send, error } = await create();

    const result = await mailer.send("person@example.com", "1234567");

    expect(result.isSuccess).toBe(false);
    expect(mockRender).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith("password_reset_mail_failed");
  });

  it("sanitizes renderer rejection and provider false/rejection to one static event", async () => {
    const { mailer, send, error } = await create(async () => false);
    mockRender.mockRejectedValueOnce(new Error("private render failure"));
    const renderFailure = await mailer.send("private@example.com", "00123456");
    expect(renderFailure.isSuccess).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);

    const rejectedSend = await create(() =>
      Promise.reject(new Error("private provider failure"))
    );
    const providerFailure = await rejectedSend.mailer.send(
      "private@example.com",
      "00123456"
    );
    expect(providerFailure.isSuccess).toBe(false);
    expect(rejectedSend.error).toHaveBeenCalledWith(
      "password_reset_mail_failed"
    );

    const rejectedResult = await mailer.send("private@example.com", "00123456");
    expect(rejectedResult.isSuccess).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(2);
    expect(error.mock.calls).toEqual([
      ["password_reset_mail_failed"],
      ["password_reset_mail_failed"],
    ]);
  });

  it("returns promptly when rendering never settles and cleans up its deadline timer", async () => {
    jest.useFakeTimers();
    mockRender.mockReturnValueOnce(new Promise(() => undefined));
    const { mailer, send, error } = await create();

    const sending = mailer.send("person@example.com", "00123456");
    await jest.advanceTimersByTimeAsync(2000);
    const result = await sending;

    expect(result.isSuccess).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith("password_reset_mail_failed");
    expect(jest.getTimerCount()).toBe(0);
  });

  it("returns promptly when send never settles and logs once", async () => {
    jest.useFakeTimers();
    const { mailer, error } = await create(
      async () => new Promise<boolean>(() => undefined)
    );

    const sending = mailer.send("person@example.com", "00123456");
    await jest.advanceTimersByTimeAsync(2000);
    const result = await sending;

    expect(result.isSuccess).toBe(false);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith("password_reset_mail_failed");
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each([
    false,
    true,
  ])("handles provider completion after deadline without a second log (reject=%s)", async (rejectLate) => {
    jest.useFakeTimers();
    let resolveProvider: ((accepted: boolean) => void) | undefined;
    let rejectProvider: ((reason: Error) => void) | undefined;
    const { mailer, error } = await create(
      () =>
        new Promise<boolean>((resolve, reject) => {
          resolveProvider = resolve;
          rejectProvider = reject;
        })
    );

    const sending = mailer.send("person@example.com", "00123456");
    await jest.advanceTimersByTimeAsync(2000);
    expect((await sending).isSuccess).toBe(false);
    expect(error).toHaveBeenCalledTimes(1);

    if (rejectLate) {
      rejectProvider?.(new Error("late private provider failure"));
    } else {
      resolveProvider?.(true);
    }
    await Promise.resolve();
    await Promise.resolve();

    expect(error).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("uses one shared render and provider budget and rejects the exact deadline", async () => {
    jest.useFakeTimers();
    const { mailer, send, error } = await create(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 499));
      return true;
    });
    mockRender.mockImplementationOnce(
      async () =>
        await new Promise<string>((resolve) =>
          setTimeout(() => resolve("<p>00123456</p>"), 1500)
        )
    );
    const withinBudget = mailer.send("within@example.com", "00123456");
    await jest.advanceTimersByTimeAsync(1999);
    expect((await withinBudget).isSuccess).toBe(true);
    expect(error).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);

    const exactDeadline = await create(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 500));
      return true;
    });
    mockRender.mockImplementationOnce(
      async () =>
        await new Promise<string>((resolve) =>
          setTimeout(() => resolve("<p>00987654</p>"), 1500)
        )
    );
    const atDeadline = exactDeadline.mailer.send(
      "deadline@example.com",
      "00987654"
    );
    await jest.advanceTimersByTimeAsync(2000);

    expect((await atDeadline).isSuccess).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(exactDeadline.error).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });
});
