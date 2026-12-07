import type { ForgotPasswordPayload } from "@atlas/schemas/lib/auth/forgot-password.ts";
import AuthenticationError from "@modules/auth/domain/error/index.ts";
import type { PasswordResetRepository } from "@modules/auth/domain/password-reset-repository.ts";
import type { PasswordResetMailer } from "@modules/auth/infrastructure/password-reset-mailer.ts";
import type { PasswordResetRateLimiter } from "@modules/auth/infrastructure/password-reset-rate-limiter.ts";
import { Result } from "@shared/domain/result.ts";
import type { Logger } from "@shared/infrastructure/services/logger.ts";
import { tryCatch } from "@shared/utils/try-catch.ts";
import { inject, injectable } from "inversify";

@injectable()
export class ForgotPasswordUseCase {
  private readonly rateLimiter: PasswordResetRateLimiter;
  private readonly repository: PasswordResetRepository;
  private readonly mailer: PasswordResetMailer;
  private readonly logger: Logger;

  constructor(
    @inject("PasswordResetRateLimiter")
    rateLimiter: PasswordResetRateLimiter,
    @inject("PasswordResetRepository")
    repository: PasswordResetRepository,
    @inject("PasswordResetMailer")
    mailer: PasswordResetMailer,
    @inject("Logger") logger: Logger
  ) {
    this.rateLimiter = rateLimiter;
    this.repository = repository;
    this.mailer = mailer;
    this.logger = logger;
  }

  async run(
    dto: ForgotPasswordPayload
  ): Promise<Result<void, AuthenticationError>> {
    const admission = await tryCatch(
      Promise.resolve().then(() => this.rateLimiter.admitEmail(dto.email))
    );
    if (!admission.isSuccess) {
      return Result.fail(AuthenticationError.passwordResetServiceUnavailable());
    }

    const admissionResult = admission.getData();
    if (!admissionResult.isSuccess) {
      return Result.fail(AuthenticationError.passwordResetServiceUnavailable());
    }
    if (!admissionResult.getData().allowed) {
      return Result.success(undefined);
    }

    const issuance = await tryCatch(
      Promise.resolve().then(() => this.repository.issue(dto.email))
    );
    if (!issuance.isSuccess) {
      this.logger.error("password_reset_issuance_unexpected_failure");
      return Result.success(undefined);
    }

    const issuanceResult = issuance.getData();
    if (!issuanceResult.isSuccess) {
      return Result.success(undefined);
    }
    const outcome = issuanceResult.getData();
    if (outcome.kind === "not-issued") {
      return Result.success(undefined);
    }

    const sending = await tryCatch(
      Promise.resolve().then(() => this.mailer.send(dto.email, outcome.code))
    );
    if (!sending.isSuccess) {
      this.logger.error("password_reset_mail_unexpected_failure");
      return Result.success(undefined);
    }

    return Result.success(undefined);
  }
}
