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

  it("sanitizes synchronous renderer and provider throws to one static event", async () => {
    const renderFailureMailer = await create();
    mockRender.mockImplementationOnce(() => {
      throw new Error("private synchronous render failure");
    });
    const renderFailure = await renderFailureMailer.mailer.send(
      "private@example.com",
      "00123456"
    );
    expect(renderFailure.isSuccess).toBe(false);
    expect(renderFailureMailer.send).not.toHaveBeenCalled();
    expect(renderFailureMailer.error.mock.calls).toEqual([
      ["password_reset_mail_failed"],
    ]);

    const providerFailureMailer = await create(() => {
      throw new Error("private synchronous provider failure");
    });
    const providerFailure = await providerFailureMailer.mailer.send(
      "private@example.com",
      "00123456"
    );
    expect(providerFailure.isSuccess).toBe(false);
    expect(providerFailureMailer.error.mock.calls).toEqual([
      ["password_reset_mail_failed"],
    ]);
  });

  it("waits for rendering and sending even after more than two seconds", async () => {
    jest.useFakeTimers();
    let finishRender: ((html: string) => void) | undefined;
    let finishSend: ((accepted: boolean) => void) | undefined;
    let notifySendStarted: (() => void) | undefined;
    const sendStarted = new Promise<void>((resolve) => {
      notifySendStarted = resolve;
    });
    mockRender.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        finishRender = resolve;
      })
    );
    const { mailer, send, error } = await create(
      () =>
        new Promise<boolean>((resolve) => {
          finishSend = resolve;
          notifySendStarted?.();
        })
    );

    const sending = mailer.send("person@example.com", "00123456");
    let settled = false;
    const completion = sending.then((result) => {
      settled = true;
      return result;
    });

    await jest.advanceTimersByTimeAsync(2001);
    expect(mockRender).toHaveBeenCalledWith({ code: "00123456" });
    expect(send).not.toHaveBeenCalled();
    expect(settled).toBe(false);
    finishRender?.("<p>00123456</p>");
    await sendStarted;
    await jest.advanceTimersByTimeAsync(2001);
    expect(send).toHaveBeenCalledWith({
      to: "person@example.com",
      subject: "Restablece tu contraseña de Atlas",
      htmlBody: "<p>00123456</p>",
    });
    expect(settled).toBe(false);

    finishSend?.(true);
    expect((await completion).isSuccess).toBe(true);
    expect(error).not.toHaveBeenCalled();
  });
});
