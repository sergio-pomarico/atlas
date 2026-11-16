import type { UserEntity } from "@atlas/entities/user.ts";
import AuthenticationError from "@modules/auth/domain/error/index.ts";
import type {
  IssueOutcome,
  PasswordResetRepository,
} from "@modules/auth/domain/password-reset-repository.ts";
import { User } from "@modules/auth/domain/user.ts";
import type { PasswordResetCodeService } from "@modules/auth/infrastructure/password-reset-code-service.ts";
import { Result } from "@shared/domain/result.ts";
import type { Logger } from "@shared/infrastructure/services/logger.ts";
import type { PrismaService } from "@shared/infrastructure/services/prisma.ts";
import { tryCatch } from "@shared/utils/try-catch.ts";
import { inject, injectable } from "inversify";

const cooldownMs = 60_000;
const resetLifetimeMs = 15 * 60 * 1000;

interface EffectiveTimeRow {
  effectiveNow: Date;
}

@injectable()
export class PasswordResetRepositoryImpl implements PasswordResetRepository {
  private readonly prismaService: PrismaService;
  private readonly codeService: PasswordResetCodeService;
  private readonly logger: Logger;

  constructor(
    @inject("PrismaService") prismaService: PrismaService,
    @inject("PasswordResetCodeService")
    codeService: PasswordResetCodeService,
    @inject("Logger") logger: Logger
  ) {
    this.prismaService = prismaService;
    this.codeService = codeService;
    this.logger = logger;
  }

  async issue(
    email: string
  ): Promise<Result<IssueOutcome, AuthenticationError>> {
    const operation = async (): Promise<IssueOutcome> => {
      await this.codeService.ensureReady();

      return await this.prismaService.getClient().$transaction<IssueOutcome>(
        async (tx) => {
          const rows = await tx.$queryRaw<UserEntity[]>`
            SELECT
              "id",
              "email",
              "phone",
              "password",
              "is_verified" AS "verified",
              "status",
              "failed_login_attempts" AS "failedLoginAttempts",
              "created_at" AS "createdAt",
              "updated_at" AS "updatedAt"
            FROM "User"
            WHERE "email" = ${email}
            FOR UPDATE
          `;
          const [row] = rows;

          if (!(row && new User(row).canRecoverPassword())) {
            return { kind: "not-issued" };
          }

          const previous = await tx.passwordReset.findUnique({
            where: { userId: row.id },
          });
          const [clock] = await tx.$queryRaw<EffectiveTimeRow[]>`
            SELECT clock_timestamp() AS "effectiveNow"
          `;
          if (!clock) {
            throw new Error("Database clock unavailable");
          }

          const issuedAt = clock.effectiveNow;
          if (
            previous &&
            issuedAt.getTime() < previous.lastIssuedAt.getTime() + cooldownMs
          ) {
            return { kind: "not-issued" };
          }

          const code = await this.generateDistinctCode(row.id, previous);

          const codeDigest = await this.codeService.digest(
            { userId: row.id, issuedAt },
            code
          );
          const data = {
            codeDigest,
            failedAttempts: 0,
            lastIssuedAt: issuedAt,
            expiresAt: new Date(issuedAt.getTime() + resetLifetimeMs),
          };
          await tx.passwordReset.upsert({
            where: { userId: row.id },
            create: { userId: row.id, ...data },
            update: data,
          });

          return { kind: "issued", code };
        },
        { maxWait: 500, timeout: 1500 }
      );
    };

    const result = await tryCatch<IssueOutcome, Error>(operation());
    if (!result.isSuccess) {
      this.logger.error("password_reset_issuance_failed");
      return Result.fail(AuthenticationError.passwordResetIssuanceFailed());
    }
    return Result.success(result.getData());
  }

  private async generateDistinctCode(
    userId: string,
    previous: { codeDigest: string | null; lastIssuedAt: Date } | null
  ): Promise<string> {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const candidate = this.codeService.generate();
      const repeatsPrevious = previous?.codeDigest
        ? await this.codeService.matches(
            { userId, issuedAt: previous.lastIssuedAt },
            candidate,
            previous.codeDigest
          )
        : false;
      if (!repeatsPrevious) {
        return candidate;
      }
    }
    throw new Error("Unable to generate a distinct reset code");
  }
}
