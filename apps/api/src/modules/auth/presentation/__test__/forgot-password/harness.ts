import type { UserStatusType } from "@atlas/entities/user.ts";
import {
  type StartedPostgresTestDatabase,
  startPostgresTestDatabase,
} from "@helpers/test/postgres.ts";
import {
  type StartedRedisTestService,
  startRedisTestService,
} from "@helpers/test/redis.ts";
import {
  emailKeys,
  ipKey,
  removeKeys,
  TEST_PASSWORD_RESET_HMAC_KEY,
} from "@helpers/test/redis-fixtures.ts";
import { jest } from "@jest/globals";
import type { SecretManagerService } from "@shared/infrastructure/services/secret-manager.ts";
import { Pool } from "pg";

type JsonLog = unknown[];
interface EmailMessage {
  to: string;
  subject: string;
  htmlBody: string;
}
type TransportMode = "accept" | "false" | "throw" | "deferred";
interface Gate {
  promise: Promise<void>;
  resolve(): void;
  reject(error: Error): void;
}
const renderedCodePattern = /\b\d{8}\b/;

function deferred(): Gate {
  let resolvePromise!: () => void;
  let rejectPromise!: (error: Error) => void;
  const promise = new Promise<void>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return {
    promise,
    resolve: resolvePromise,
    reject: rejectPromise,
  };
}

function releaseBarrier(release: (() => void) | undefined): void {
  if (release) {
    release();
  }
}

async function captureCleanupFailure(
  failures: unknown[],
  cleanup: () => Promise<void>
): Promise<void> {
  try {
    await cleanup();
  } catch (error) {
    failures.push(error);
  }
}

export function restoreForgotPasswordSnapshots(
  auth: { restore(): void } | undefined,
  shared: { restore(): void } | undefined,
  restoreSpies: () => void
): unknown[] {
  const failures: unknown[] = [];
  try {
    auth?.restore();
  } catch (error) {
    failures.push(error);
  }
  try {
    shared?.restore();
  } catch (error) {
    failures.push(error);
  }
  try {
    restoreSpies();
  } catch (error) {
    failures.push(error);
  }
  return failures;
}

export interface ForgotPasswordE2EContext {
  app: import("express").Application;
  postgres: StartedPostgresTestDatabase;
  redis: StartedRedisTestService;
  pool: Pool;
  emails: EmailMessage[];
  logs: JsonLog[];
  keys: Set<string>;
  privacyCanaries: Set<string>;
  addPrivacyCanaries(...canaries: string[]): void;
  users: Map<string, string>;
  observedIps: Set<string>;
  transport: {
    mode: TransportMode;
    gate: Gate | undefined;
    observe: ((message: EmailMessage) => Promise<void>) | undefined;
    onCapture: (() => void) | undefined;
    send(message: EmailMessage): Promise<boolean>;
  };
  passwordResetRepository: {
    issue(email: string): Promise<unknown>;
  };
  rateLimiter: {
    admitEmail(email: string): Promise<unknown>;
    admitForgotIp(ip: string): Promise<unknown>;
  };
  afterEmailAdmission: (() => Promise<void>) | undefined;
  track<T>(operation: PromiseLike<T>): Promise<T>;
  setLuaAdmissionRelease(release: (() => void) | undefined): void;
  setAdmissionFault(method: "ip" | "email", error: Error | undefined): void;
  secretNames: string[];
  restoreSuiteSpies(): void;
  codeService: {
    digest(
      context: { userId: string; issuedAt: Date },
      code: string
    ): Promise<string>;
    matches(
      context: { userId: string; issuedAt: Date },
      code: string,
      digest: string
    ): Promise<boolean>;
  };
  createUser(input: {
    email: string;
    status?: UserStatusType;
    verified?: boolean;
    failedLoginAttempts?: number;
  }): Promise<{
    id: string;
    password: string;
    status: string;
    failedLoginAttempts: number;
  }>;
  reset(afterDrain?: () => void): Promise<void>;
  stop(): Promise<void>;
}

export async function startForgotPasswordE2EContext(): Promise<ForgotPasswordE2EContext> {
  const secretNames: string[] = [];
  const secretManager = {
    getSecret: jest.fn((name: string) => {
      secretNames.push(name);
      if (name === "PASSWORD_RESET_HMAC_KEY") {
        return Promise.resolve({ secretValue: TEST_PASSWORD_RESET_HMAC_KEY });
      }
      return Promise.reject(new Error("Unexpected test secret request."));
    }),
  };
  jest.unstable_mockModule(
    "@shared/infrastructure/services/secret-manager.ts",
    () => ({
      SecretManagerService: {
        getInstance: () => secretManager,
      },
    })
  );

  const sharedContainer = (await import("@shared/infrastructure/container.ts"))
    .default;
  const authContainer = (
    await import("@modules/auth/infrastructure/container.ts")
  ).default;
  const [
    { PasswordResetCodeService },
    { PasswordResetRateLimiter },
    { PasswordResetRepositoryImpl },
    { PasswordResetMailer },
    { ArgonPasswordHasher },
    { Server },
    { Logger },
  ] = await Promise.all([
    import("@modules/auth/infrastructure/password-reset-code-service.ts"),
    import("@modules/auth/infrastructure/password-reset-rate-limiter.ts"),
    import("@modules/auth/infrastructure/password-reset-repository-impl.ts"),
    import("@modules/auth/infrastructure/password-reset-mailer.ts"),
    import("@modules/auth/infrastructure/password-hasher-impl.ts"),
    import("@shared/infrastructure/server.ts"),
    import("@shared/infrastructure/services/logger.ts"),
  ]);

  let sharedSnapshot = false;
  let authSnapshot = false;
  let postgres: StartedPostgresTestDatabase | undefined;
  let redis: StartedRedisTestService | undefined;
  let pool: Pool | undefined;
  let server: InstanceType<typeof Server> | undefined;
  let stopped = false;
  const pending: Promise<unknown>[] = [];
  let releaseLuaAdmission: (() => void) | undefined;
  const emails: EmailMessage[] = [];
  const logs: JsonLog[] = [];
  const keys = new Set<string>();
  const privacyCanaries = new Set<string>([
    TEST_PASSWORD_RESET_HMAC_KEY,
    "SELECT ",
    "UPDATE ",
    "INSERT ",
    "DELETE ",
    "FOR UPDATE NOWAIT",
  ]);
  const users = new Map<string, string>();
  const observedIps = new Set<string>();
  const caseSpies: Array<{ mockRestore(): void }> = [];
  let ipAdmissionFault: Error | undefined;
  let emailAdmissionFault: Error | undefined;

  try {
    postgres = await startPostgresTestDatabase();
    redis = await startRedisTestService();
    pool = new Pool({ connectionString: postgres.databaseUrl });

    sharedContainer.snapshot();
    sharedSnapshot = true;
    authContainer.snapshot();
    authSnapshot = true;
    sharedContainer
      .rebindSync("PrismaService")
      .toConstantValue(postgres.prismaService);
    sharedContainer
      .rebindSync("RedisService")
      .toConstantValue(redis.redisService);
    const testPostgres = postgres;

    // Captures the logger singleton shared by DI and error middleware. The
    // Redis helper's separate silent logger is intentionally out of scope.
    const logger = Logger.getInstance();
    const loggerMethods = ["error", "fatal", "info", "warn", "debug"] as const;
    for (const method of loggerMethods) {
      jest.spyOn(logger, method).mockImplementation(((...args: unknown[]) => {
        logs.push(args);
      }) as never);
    }

    const transport = {
      mode: "accept" as TransportMode,
      gate: undefined as Gate | undefined,
      observe: undefined as
        | ((message: EmailMessage) => Promise<void>)
        | undefined,
      onCapture: undefined as (() => void) | undefined,
      async send(message: EmailMessage): Promise<boolean> {
        emails.push(message);
        privacyCanaries.add(message.to);
        privacyCanaries.add(message.htmlBody);
        const code = message.htmlBody.match(renderedCodePattern)?.[0];
        if (code) {
          privacyCanaries.add(code);
        }
        transport.onCapture?.();
        if (transport.observe) {
          await transport.observe(message);
        }
        if (transport.mode === "throw") {
          throw new Error("private test transport failure");
        }
        if (transport.mode === "false") {
          return false;
        }
        if (transport.mode === "deferred") {
          const gate = transport.gate;
          if (!gate) {
            throw new Error("Missing controlled transport gate.");
          }
          await gate.promise;
        }
        return true;
      },
    };
    const emailService = {
      send: (message: EmailMessage) => transport.send(message),
    };
    sharedContainer.rebindSync("EmailService").toConstantValue(emailService);
    const secretService = secretManager as unknown as Pick<
      SecretManagerService,
      "getSecret"
    >;
    const codeService = new PasswordResetCodeService(secretService);
    const rateLimiter = new PasswordResetRateLimiter(
      redis.redisService,
      secretService
    );
    const passwordResetRepository = new PasswordResetRepositoryImpl(
      postgres.prismaService,
      codeService,
      logger
    );
    const mailer = new PasswordResetMailer(emailService as never, logger);
    authContainer
      .rebindSync("PasswordResetCodeService")
      .toConstantValue(codeService);
    authContainer
      .rebindSync("PasswordResetRateLimiter")
      .toConstantValue(rateLimiter);
    authContainer
      .rebindSync("PasswordResetRepository")
      .toConstantValue(passwordResetRepository);
    authContainer.rebindSync("PasswordResetMailer").toConstantValue(mailer);

    const actualAdmitForgotIp = rateLimiter.admitForgotIp.bind(rateLimiter);
    jest
      .spyOn(rateLimiter, "admitForgotIp")
      .mockImplementation(async (ip: string) => {
        observedIps.add(ip);
        keys.add(ipKey("forgot", ip));
        if (ipAdmissionFault) {
          throw ipAdmissionFault;
        }
        return await actualAdmitForgotIp(ip);
      });
    let afterEmailAdmission: (() => Promise<void>) | undefined;
    const actualAdmitEmail = rateLimiter.admitEmail.bind(rateLimiter);
    jest
      .spyOn(rateLimiter, "admitEmail")
      .mockImplementation(async (email: string) => {
        keys.add(emailKeys(email)[0]);
        keys.add(emailKeys(email)[1]);
        if (emailAdmissionFault) {
          throw emailAdmissionFault;
        }
        const admission = await actualAdmitEmail(email);
        if (admission.isSuccess && admission.getData().allowed) {
          await afterEmailAdmission?.();
        }
        return admission;
      });
    const actualIssue = passwordResetRepository.issue.bind(
      passwordResetRepository
    );
    caseSpies.push(
      jest
        .spyOn(passwordResetRepository, "issue")
        .mockImplementation(async (email: string) => {
          users.set(email, users.get(email) ?? "");
          return await actualIssue(email);
        })
    );

    server = new Server(0);
    const passwordHasher = new ArgonPasswordHasher();
    let phoneSequence = 0;

    const context: ForgotPasswordE2EContext = {
      app: server.app,
      postgres,
      redis,
      pool,
      emails,
      logs,
      keys,
      privacyCanaries,
      addPrivacyCanaries(...canaries) {
        for (const canary of canaries) {
          privacyCanaries.add(canary);
        }
      },
      users,
      observedIps,
      transport,
      passwordResetRepository,
      rateLimiter,
      secretNames,
      restoreSuiteSpies() {
        for (const spy of caseSpies.splice(0)) {
          spy.mockRestore();
        }
      },
      get afterEmailAdmission() {
        return afterEmailAdmission;
      },
      set afterEmailAdmission(value: (() => Promise<void>) | undefined) {
        afterEmailAdmission = value;
      },
      codeService,
      track<T>(operation: PromiseLike<T>) {
        const promise = Promise.resolve(operation);
        pending.push(promise);
        return promise;
      },
      setLuaAdmissionRelease(release) {
        releaseLuaAdmission = release;
      },
      setAdmissionFault(method, error) {
        if (error) {
          privacyCanaries.add(error.message);
          if (error.stack) {
            privacyCanaries.add(error.stack);
          }
          if (error.cause instanceof Error) {
            privacyCanaries.add(error.cause.message);
            if (error.cause.stack) {
              privacyCanaries.add(error.cause.stack);
            }
          }
        }
        if (method === "ip") {
          ipAdmissionFault = error;
        } else {
          emailAdmissionFault = error;
        }
      },
      async createUser(input) {
        privacyCanaries.add(input.email);
        const password = await passwordHasher.hash("FixturePassword#2026");
        const user = await testPostgres.prisma.user.create({
          data: {
            email: input.email,
            failedLoginAttempts: input.failedLoginAttempts ?? 0,
            password,
            phone: `555${String(++phoneSequence).padStart(7, "0")}`,
            status: input.status ?? "ACTIVE",
            verified: input.verified ?? true,
          },
        });
        users.set(input.email, user.id);
        return user;
      },
      async reset(afterDrain) {
        releaseBarrier(releaseLuaAdmission);
        releaseLuaAdmission = undefined;
        transport.gate?.resolve();
        transport.gate = undefined;
        transport.mode = "accept";
        transport.onCapture = undefined;
        transport.observe = undefined;
        afterEmailAdmission = undefined;
        ipAdmissionFault = undefined;
        emailAdmissionFault = undefined;
        const failures: unknown[] = [];
        const attempt = async (operation: () => Promise<unknown>) => {
          try {
            await operation();
          } catch (error) {
            failures.push(error);
          }
        };
        await Promise.allSettled(pending.splice(0));
        if (afterDrain) {
          try {
            afterDrain();
          } catch (error) {
            failures.push(error);
          }
        }
        await attempt(
          async () =>
            redis?.redisService.connect(redis.redisUrl) ?? Promise.resolve()
        );
        const ids = [...users.values()].filter(Boolean);
        if (ids.length) {
          await attempt(
            async () =>
              postgres?.prisma.passwordReset.deleteMany({
                where: { userId: { in: ids } },
              }) ?? Promise.resolve()
          );
          await attempt(
            async () =>
              postgres?.prisma.session.deleteMany({
                where: { userId: { in: ids } },
              }) ?? Promise.resolve()
          );
          await attempt(
            async () =>
              postgres?.prisma.user.deleteMany({
                where: { id: { in: ids } },
              }) ?? Promise.resolve()
          );
        }
        users.clear();
        if (keys.size) {
          await attempt(async () =>
            redis
              ? removeKeys(redis.redisService, [...keys])
              : Promise.resolve()
          );
        }
        keys.clear();
        emails.splice(0);
        logs.splice(0);
        observedIps.clear();
        privacyCanaries.clear();
        privacyCanaries.add(TEST_PASSWORD_RESET_HMAC_KEY);
        privacyCanaries.add("SELECT ");
        privacyCanaries.add("UPDATE ");
        privacyCanaries.add("INSERT ");
        privacyCanaries.add("DELETE ");
        privacyCanaries.add("FOR UPDATE NOWAIT");
        if (failures.length) {
          throw failures[0];
        }
      },
      async stop() {
        if (stopped) {
          return;
        }
        stopped = true;
        const failures: unknown[] = [];
        try {
          await context.reset();
        } catch (error) {
          failures.push(error);
        }
        for (const close of [
          async () => await server?.stop(),
          async () => await pool?.end(),
          async () => await redis?.stop(),
          async () => await postgres?.stop(),
        ]) {
          try {
            await close();
          } catch (error) {
            failures.push(error);
          }
        }
        failures.push(
          ...restoreForgotPasswordSnapshots(
            authSnapshot ? authContainer : undefined,
            sharedSnapshot ? sharedContainer : undefined,
            () => {
              context.restoreSuiteSpies();
              jest.restoreAllMocks();
            }
          )
        );
        authSnapshot = false;
        sharedSnapshot = false;
        if (failures.length) {
          throw failures[0];
        }
      },
    };
    return context;
  } catch (error) {
    const failures: unknown[] = [error];
    await captureCleanupFailure(failures, async () => {
      await pool?.end();
    });
    await captureCleanupFailure(failures, async () => {
      await redis?.stop();
    });
    await captureCleanupFailure(failures, async () => {
      await postgres?.stop();
    });
    failures.push(
      ...restoreForgotPasswordSnapshots(
        authSnapshot ? authContainer : undefined,
        sharedSnapshot ? sharedContainer : undefined,
        () => {
          for (const spy of caseSpies.splice(0)) {
            spy.mockRestore();
          }
          jest.restoreAllMocks();
        }
      )
    );
    authSnapshot = false;
    sharedSnapshot = false;
    throw failures[0];
  }
}

export function codeFromHtml(html: string): string {
  const match = html.match(renderedCodePattern);
  if (!match) {
    throw new Error("Rendered recovery email has no code.");
  }
  return match[0];
}

export function isSensitiveIn(value: unknown, canaries: string[]): boolean {
  const visited = new Set<object>();
  const inspect = (candidate: unknown): boolean => {
    if (typeof candidate === "string") {
      return canaries.some((canary) => candidate.includes(canary));
    }
    if (
      candidate === null ||
      (typeof candidate !== "object" && typeof candidate !== "function")
    ) {
      return false;
    }
    const object = candidate as Record<string, unknown>;
    if (visited.has(object)) {
      return false;
    }
    visited.add(object);
    if (
      candidate instanceof Error &&
      (inspect(candidate.message) ||
        inspect(candidate.stack) ||
        inspect(candidate.cause))
    ) {
      return true;
    }
    return Object.values(object).some(inspect);
  };
  return inspect(value);
}

export { deferred };
