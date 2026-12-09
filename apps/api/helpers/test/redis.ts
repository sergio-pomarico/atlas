import type { Logger } from "@shared/infrastructure/services/logger.ts";
import { RedisService } from "@shared/infrastructure/services/redis.ts";
import type { SecretManagerService } from "@shared/infrastructure/services/secret-manager.ts";
import { tryCatch } from "@shared/utils/try-catch.ts";
import { GenericContainer, type StartedTestContainer } from "testcontainers";

export interface StartedRedisTestService {
  redisUrl: string;
  redisService: RedisService;
  stop(): Promise<void>;
}

export async function startRedisTestService(): Promise<StartedRedisTestService> {
  const container = await new GenericContainer("redis:8")
    .withExposedPorts(6379)
    .start();

  const redisUrl = `redis://${container.getHost()}:${container.getMappedPort(
    6379
  )}`;
  const redisService = new RedisService(
    {
      getSecret: async () => ({ secretValue: redisUrl }),
    } as unknown as SecretManagerService,
    {
      error: () => undefined,
    } as unknown as Logger
  );
  try {
    await redisService.connect(redisUrl);
  } catch (error) {
    await tryCatch(Promise.resolve().then(() => redisService.disconnect()));
    await tryCatch(Promise.resolve().then(() => container.stop()));
    throw error;
  }

  return {
    redisUrl,
    redisService,
    stop: () => stopRedisTestService(redisService, container),
  };
}

export async function stopRedisTestService(
  redisService: RedisService,
  container: StartedTestContainer
): Promise<void> {
  try {
    await redisService.disconnect();
  } finally {
    await container.stop();
  }
}
