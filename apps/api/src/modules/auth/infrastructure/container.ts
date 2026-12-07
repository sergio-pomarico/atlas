import "reflect-metadata";
import { ForgotPasswordUseCase } from "@modules/auth/application/forgot-password-usecase.ts";
import { LoginUserUseCase } from "@modules/auth/application/login-usecase.ts";
import { LogoutUserUseCase } from "@modules/auth/application/logout-usecase.ts";
import { RefreshAccessTokenUseCase } from "@modules/auth/application/refresh-access-token-usecase.ts";
import type { PasswordHasher } from "@modules/auth/domain/password-hasher.ts";
import type { PasswordResetRepository } from "@modules/auth/domain/password-reset-repository.ts";
import type { AuthRepository } from "@modules/auth/domain/repository.ts";
import type { SessionRepository } from "@modules/auth/domain/session-repository.ts";
import { ArgonPasswordHasher } from "@modules/auth/infrastructure/password-hasher-impl.ts";
import { PasswordResetCodeService } from "@modules/auth/infrastructure/password-reset-code-service.ts";
import { PasswordResetMailer } from "@modules/auth/infrastructure/password-reset-mailer.ts";
import { PasswordResetRateLimiter } from "@modules/auth/infrastructure/password-reset-rate-limiter.ts";
import { PasswordResetRepositoryImpl } from "@modules/auth/infrastructure/password-reset-repository-impl.ts";
import { AuthRepositoryImpl } from "@modules/auth/infrastructure/reporitory-impl.ts";
import { SessionRepositoryImpl } from "@modules/auth/infrastructure/session-repository-impl.ts";
import { AuthMiddleware } from "@modules/auth/presentation/auth-middleware.ts";
import { AuthController } from "@modules/auth/presentation/controller.ts";
import sharedContainer from "@shared/infrastructure/container.ts";
import { JWTService } from "@shared/infrastructure/services/jwt.ts";
import { envConfig } from "@shared/utils/config.ts";
import { Container } from "inversify";

const authContainer = new Container({ parent: sharedContainer });

authContainer.bind<AuthController>("AuthController").to(AuthController);
authContainer.bind<LoginUserUseCase>("LoginUserUseCase").to(LoginUserUseCase);
authContainer
  .bind<ForgotPasswordUseCase>("ForgotPasswordUseCase")
  .to(ForgotPasswordUseCase);
authContainer
  .bind<LogoutUserUseCase>("LogoutUserUseCase")
  .to(LogoutUserUseCase);
authContainer
  .bind<RefreshAccessTokenUseCase>("RefreshAccessTokenUseCase")
  .to(RefreshAccessTokenUseCase);
authContainer.bind<AuthMiddleware>("AuthMiddleware").to(AuthMiddleware);
authContainer.bind<AuthRepository>("AuthRepository").to(AuthRepositoryImpl);
authContainer
  .bind<SessionRepository>("SessionRepository")
  .to(SessionRepositoryImpl);
authContainer.bind<PasswordHasher>("PasswordHasher").to(ArgonPasswordHasher);
authContainer
  .bind<PasswordResetRepository>("PasswordResetRepository")
  .to(PasswordResetRepositoryImpl);
authContainer
  .bind<PasswordResetCodeService>("PasswordResetCodeService")
  .to(PasswordResetCodeService)
  .inSingletonScope();
authContainer
  .bind<PasswordResetRateLimiter>("PasswordResetRateLimiter")
  .to(PasswordResetRateLimiter)
  .inSingletonScope();
authContainer
  .bind<PasswordResetMailer>("PasswordResetMailer")
  .to(PasswordResetMailer)
  .inSingletonScope();
authContainer
  .bind<number>("SessionTtlDays")
  .toConstantValue(envConfig().sessionTtlDays);
authContainer
  .bind<JWTService>("JWTService")
  .toConstantValue(JWTService.getInstance());

export default authContainer;
