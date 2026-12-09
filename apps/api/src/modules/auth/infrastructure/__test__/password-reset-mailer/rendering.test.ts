import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { PasswordResetMailer } from "@modules/auth/infrastructure/password-reset-mailer.ts";
import type { EmailService } from "@shared/infrastructure/services/email.ts";
import type { Logger } from "@shared/infrastructure/services/logger.ts";

const makeMailer = () => {
  const send = jest.fn<EmailService["send"]>().mockResolvedValue(true);
  const error = jest.fn<Logger["error"]>();
  const emailService = { send } as unknown as EmailService;
  const logger = { error } as unknown as Logger;
  return {
    mailer: new PasswordResetMailer(emailService, logger),
    send,
    error,
  };
};

describe("PasswordResetMailer with the public email template export", () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("uses the public renderer and renders a fresh code for each send", async () => {
    const { mailer, send } = makeMailer();

    const result = await mailer.send(" User@Example.com ", "00123456");

    expect(result.isSuccess).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    const [[payload]] = send.mock.calls as [Parameters<EmailService["send"]>];
    expect(payload).toMatchObject({
      to: " User@Example.com ",
      subject: "Restablece tu contraseña de Atlas",
    });
    expect(payload.htmlBody).toContain("00123456");
    expect(payload.htmlBody).toContain("15 minutos");
    expect(payload.htmlBody).not.toContain("01234567");
  });

  it("rejects invalid codes before rendering or sending and logs one static event", async () => {
    const { mailer, send, error } = makeMailer();

    const result = await mailer.send("person@example.com", "1234567");

    expect(result.isSuccess).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith("password_reset_mail_failed");
  });

  it("keeps concurrent sends isolated by recipient and rendered code", async () => {
    const { mailer, send } = makeMailer();

    const [first, second] = await Promise.all([
      mailer.send("first@example.com", "00123456"),
      mailer.send("second@example.com", "00987654"),
    ]);

    expect(first.isSuccess).toBe(true);
    expect(second.isSuccess).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
    const payloads = send.mock.calls.map(([payload]) => payload);
    expect(payloads).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          to: "first@example.com",
          htmlBody: expect.stringContaining("00123456"),
        }),
        expect.objectContaining({
          to: "second@example.com",
          htmlBody: expect.stringContaining("00987654"),
        }),
      ])
    );
  });
});
