import "reflect-metadata";

import { EmailService } from "@shared/infrastructure/services/email.ts";
import { Logger as LoggerImpl } from "@shared/infrastructure/services/logger.ts";
import { tryCatch } from "@shared/utils/try-catch.ts";
import { Container } from "inversify";
import type { Logger } from "./services/logger.ts";
import { PrismaService } from "./services/prisma.ts";
import { RedisService } from "./services/redis.ts";
import { SecretManagerService } from "./services/secret-manager.ts";

const sharedContainer = new Container();

sharedContainer
  .bind<SecretManagerService>("SecretManagerService")
  .toConstantValue(SecretManagerService.getInstance());
sharedContainer
  .bind<Logger>("Logger")
  .toConstantValue(LoggerImpl.getInstance());
sharedContainer
  .bind<PrismaService>("PrismaService")
  .to(PrismaService)
  .inSingletonScope();
sharedContainer
  .bind<RedisService>("RedisService")
  .to(RedisService)
  .inSingletonScope();
sharedContainer
  .bind<EmailService>("EmailService")
  .to(EmailService)
  .inSingletonScope();

export const initializeSharedServices = async (): Promise<void> => {
  const prismaService = sharedContainer.get<PrismaService>("PrismaService");
  await prismaService.init();
  const redisService = sharedContainer.get<RedisService>("RedisService");
  await redisService.connect();
  const emailService = sharedContainer.get<EmailService>("EmailService");
  await emailService.initialize();
};

export const disconnectSharedServices = async (): Promise<void> => {
  const redisService = sharedContainer.get<RedisService>("RedisService");
  const prismaService = sharedContainer.get<PrismaService>("PrismaService");
  const [redisResult, prismaResult] = await Promise.all([
    tryCatch(redisService.disconnect()),
    tryCatch(prismaService.disconnect()),
  ]);

  if (!(redisResult.isSuccess && prismaResult.isSuccess)) {
    throw new Error("Unable to disconnect shared services.");
  }
};

export default sharedContainer;
