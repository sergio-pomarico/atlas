import { renderPasswordResetEmail } from "@atlas/email-templates";
import { Result } from "@shared/domain/result.ts";
import type { EmailService } from "@shared/infrastructure/services/email.ts";
import type { Logger } from "@shared/infrastructure/services/logger.ts";
import { tryCatch } from "@shared/utils/try-catch.ts";
import { inject, injectable } from "inversify";

const PASSWORD_RESET_CODE_PATTERN = /^\d{8}$/;
const PASSWORD_RESET_MAIL_TIMEOUT_MS = 2000;
const PASSWORD_RESET_MAIL_SUBJECT = "Restablece tu contraseña de Atlas";

export class PasswordResetMailerError extends Error {
  constructor(message = "Password reset email could not be sent.") {
    super(message);
    this.name = "PasswordResetMailerError";
  }
}

@injectable()
export class PasswordResetMailer {
  private readonly emailService: EmailService;
  private readonly logger: Logger;

  constructor(
    @inject("EmailService") emailService: EmailService,
    @inject("Logger") logger: Logger
  ) {
    this.emailService = emailService;
    this.logger = logger;
  }

  async send(
    email: string,
    code: string
  ): Promise<Result<void, PasswordResetMailerError>> {
    if (!PASSWORD_RESET_CODE_PATTERN.test(code)) {
      this.logger.error("password_reset_mail_failed");
      return Result.fail(new PasswordResetMailerError());
    }

    const startedAt = performance.now();
    let expired = false;
    let timeout: NodeJS.Timeout | undefined;

    const deadline = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        expired = true;
        reject(new PasswordResetMailerError());
      }, PASSWORD_RESET_MAIL_TIMEOUT_MS);
    });

    const operation = async (): Promise<void> => {
      const htmlBody = await renderPasswordResetEmail({ code });
      if (
        expired ||
        performance.now() - startedAt >= PASSWORD_RESET_MAIL_TIMEOUT_MS
      ) {
        throw new PasswordResetMailerError();
      }

      const accepted = await this.emailService.send({
        to: email,
        subject: PASSWORD_RESET_MAIL_SUBJECT,
        htmlBody,
      });
      if (
        !accepted ||
        expired ||
        performance.now() - startedAt >= PASSWORD_RESET_MAIL_TIMEOUT_MS
      ) {
        throw new PasswordResetMailerError();
      }
    };

    const operationPromise = operation();
    try {
      const result = await tryCatch<void, Error>(
        Promise.race([operationPromise, deadline])
      );
      if (!result.isSuccess) {
        this.logger.error("password_reset_mail_failed");
        return Result.fail(new PasswordResetMailerError());
      }
      return Result.success(undefined);
    } finally {
      if (timeout) {
        clearTimeout(timeout);
      }
    }
  }
}
