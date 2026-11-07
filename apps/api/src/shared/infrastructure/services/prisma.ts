import { PrismaPg } from "@prisma/adapter-pg";
import {
  PrismaClientInitializationError,
  type PrismaClientKnownRequestError,
  type PrismaClientUnknownRequestError,
} from "@prisma/client/runtime/client";
import { tryCatch } from "@shared/utils/try-catch.ts";
import { inject, injectable } from "inversify";
import { Prisma, PrismaClient } from "../../../../generated/prisma/client.ts";
import type { SecretManagerService } from "./secret-manager.ts";

export type PrismaError =
  | PrismaClientKnownRequestError
  | PrismaClientUnknownRequestError;

@injectable()
export class PrismaService {
  private client: PrismaClient | null = null;
  private readonly secretManager: SecretManagerService;

  constructor(
    @inject("SecretManagerService")
    secretManager: SecretManagerService
  ) {
    this.secretManager = secretManager;
  }

  async init(): Promise<void> {
    const databaseUrl = await this.secretManager.getSecret("DATABASE_URL");
    const adapter = new PrismaPg({ connectionString: databaseUrl.secretValue });
    this.client = new PrismaClient({ adapter });
  }

  /**
   * Closes the initialized Prisma client. Calls must be awaited before another
   * lifecycle operation begins.
   */
  async disconnect(): Promise<void> {
    if (!this.client) {
      return;
    }

    const result = await tryCatch(this.client.$disconnect());
    if (!result.isSuccess) {
      throw new Error("Unable to disconnect database.");
    }

    this.client = null;
  }

  getClient(): PrismaClient {
    if (!this.client) {
      throw new PrismaClientInitializationError(
        "PrismaService has not been initialized.",
        Prisma.prismaVersion.client
      );
    }
    return this.client;
  }
}
