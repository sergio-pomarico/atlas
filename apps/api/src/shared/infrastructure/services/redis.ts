import type { Logger } from "@shared/infrastructure/services/logger.ts";
import type { SecretManagerService } from "@shared/infrastructure/services/secret-manager.ts";
import { tryCatch } from "@shared/utils/try-catch.ts";
import { inject, injectable } from "inversify";
import {
  createClient,
  type RedisClientOptions,
  type RedisClientType,
} from "redis";

type RedisValue = string | boolean | number;

const DEFAULT_TTL_SECONDS = 15 * 60;

export class RedisServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RedisServiceError";
  }
}

/**
 * Provides Redis commands backed by a single dependency-injected connection.
 */
@injectable()
export class RedisService {
  private client: RedisClientType | null = null;
  private socketAbortController: AbortController | null = null;
  private isShuttingDown = false;
  private configuredUrl: string | null = null;
  private readonly secretManager: SecretManagerService;
  private readonly logger: Logger;

  /**
   * Creates a Redis service without opening a network connection.
   * @param secretManager - Retrieves the Redis connection secret during initialization.
   */
  constructor(
    @inject("SecretManagerService") secretManager: SecretManagerService,
    @inject("Logger") logger: Logger
  ) {
    this.secretManager = secretManager;
    this.logger = logger;
  }

  /**
   * Initializes the Redis connection using an explicit URL or the Redis secret.
   * Calls must be awaited before another lifecycle operation begins.
   * @param url - Optional Redis or Redis TLS URL used instead of the secret manager.
   */
  async connect(url?: string): Promise<void> {
    if (this.client?.isReady) {
      return;
    }
    await this.openConnection(url);
  }

  /**
   * Stores a string-compatible value with an expiration.
   * @param key - Redis key.
   * @param value - String, boolean, or number to store.
   * @param ttlSeconds - Expiration in seconds.
   */
  async set(
    key: string,
    value: RedisValue,
    ttlSeconds = DEFAULT_TTL_SECONDS
  ): Promise<void> {
    await this.execute("store a Redis value", () =>
      this.requireClient().set(key, String(value), { EX: ttlSeconds })
    );
  }

  /**
   * Retrieves a string value by key.
   * @param key - Redis key.
   * @returns The stored value, or `null` when it does not exist.
   */
  async get(key: string): Promise<string | null> {
    return await this.execute("retrieve a Redis value", () =>
      this.requireClient().get(key)
    );
  }

  /**
   * Serializes and stores an object with an expiration.
   * @param key - Redis key.
   * @param value - Object to serialize.
   * @param ttlSeconds - Expiration in seconds.
   */
  async setJson<T extends object>(
    key: string,
    value: T,
    ttlSeconds = DEFAULT_TTL_SECONDS
  ): Promise<void> {
    await this.execute("store a Redis JSON value", () =>
      this.requireClient().set(key, JSON.stringify(value), { EX: ttlSeconds })
    );
  }

  /**
   * Retrieves and deserializes a JSON value by key.
   * @template T - Expected JSON value type.
   * @param key - Redis key.
   * @returns The deserialized value, or `null` when it does not exist.
   */
  async getJson<T>(key: string): Promise<T | null> {
    const value = await this.get(key);

    if (value === null) {
      return null;
    }

    return await this.execute(
      "parse a Redis JSON value",
      () => JSON.parse(value) as T
    );
  }

  /**
   * Deletes a key.
   * @param key - Redis key.
   * @returns Whether Redis deleted the key.
   */
  async delete(key: string): Promise<boolean> {
    const deletedKeys = await this.execute("delete a Redis value", () =>
      this.requireClient().del(key)
    );
    return deletedKeys === 1;
  }

  /**
   * Evaluates a Lua script with explicitly separated Redis keys and arguments.
   * @param script - Lua script to evaluate.
   * @param keys - Redis keys available to the script as `KEYS`.
   * @param arguments_ - Arguments available to the script as `ARGV`.
   * @returns The Redis script result.
   */
  async eval(
    script: string,
    keys: string[],
    arguments_: string[]
  ): Promise<unknown> {
    return await this.execute("evaluate a Redis script", () =>
      this.requireClient().eval(script, {
        keys,
        arguments: arguments_,
      })
    );
  }

  /**
   * Closes the active Redis connection. Calls must be awaited before another
   * lifecycle operation begins.
   */
  async disconnect(): Promise<void> {
    const client = this.client;
    if (!client) {
      return;
    }

    const abortController = this.socketAbortController;
    this.isShuttingDown = true;
    try {
      await this.execute("disconnect Redis", () => {
        if (!client.isOpen) {
          return;
        }
        if (client.isReady) {
          return client.close();
        }
        client.destroy();
        return undefined;
      });
    } finally {
      abortController?.abort();
      this.client = null;
      this.socketAbortController = null;
    }
  }

  private async openConnection(explicitUrl?: string): Promise<void> {
    const url = this.configuredUrl ?? (await this.resolveUrl(explicitUrl));
    this.configuredUrl = url;

    if (!this.client) {
      let hasBeenReady = false;
      this.isShuttingDown = false;
      const abortController = new AbortController();
      // Redis forwards this to node:tls, whose typings omit node:net's signal option.
      const socketOptions = {
        signal: abortController.signal,
        reconnectStrategy: () => {
          if (
            !hasBeenReady ||
            this.isShuttingDown ||
            abortController.signal.aborted
          ) {
            return false;
          }
          return 1000;
        },
      } as NonNullable<RedisClientOptions["socket"]> & {
        signal: AbortSignal;
      };
      this.client = await this.execute("configure Redis connection", () =>
        createClient({
          url,
          disableOfflineQueue: true,
          socket: socketOptions,
        })
      );
      this.socketAbortController = abortController;
      this.client.on("ready", () => {
        hasBeenReady = true;
      });
      this.client.on("error", () => {
        this.logger.error("Redis connection error.");
      });
    }

    await this.execute("connect to Redis", () =>
      this.requireClient().connect()
    );
  }

  private async resolveUrl(explicitUrl?: string): Promise<string> {
    return await this.execute("configure Redis connection", async () => {
      const url =
        explicitUrl ||
        (await this.secretManager.getSecret("REDIS_URL")).secretValue;
      const { protocol } = new URL(url);
      const allowedProtocols = explicitUrl
        ? ["redis:", "rediss:"]
        : ["rediss:"];

      if (!allowedProtocols.includes(protocol)) {
        throw new Error("Invalid Redis connection configuration.");
      }
      return url;
    });
  }

  private async execute<T>(
    operation: string,
    command: () => Promise<T> | T
  ): Promise<T> {
    const result = await tryCatch<T>(Promise.resolve().then(command));
    if (!result.isSuccess) {
      throw new RedisServiceError(`Unable to ${operation}.`);
    }
    return result.getData();
  }

  private requireClient(): RedisClientType {
    if (!this.client) {
      throw new RedisServiceError("Redis connection is unavailable.");
    }
    return this.client;
  }
}
