import { describe, expect, it, jest } from "@jest/globals";
import { ForgotPasswordUseCase } from "@modules/auth/application/forgot-password-usecase.ts";
import type {
  IssueOutcome,
  PasswordResetRepository,
} from "@modules/auth/domain/password-reset-repository.ts";
import type { PasswordResetMailer } from "@modules/auth/infrastructure/password-reset-mailer.ts";
import type { PasswordResetRateLimiter } from "@modules/auth/infrastructure/password-reset-rate-limiter.ts";
import { AuthController } from "@modules/auth/presentation/controller.ts";
import { Result } from "@shared/domain/result.ts";
import errorMiddleware from "@shared/infrastructure/middlewares/error.ts";
import type { Logger } from "@shared/infrastructure/services/logger.ts";
import express from "express";
import request from "supertest";

interface Mode {
  ip: "allow" | "deny" | "fail" | "throw";
  email: "allow" | "deny" | "fail";
  issue: "issued" | "not-issued" | "fail" | "throw";
  mail: "success" | "fail" | "throw";
}

let mode: Mode;
let admitForgotIp: jest.Mock;
let admitEmail: jest.Mock;
let issue: jest.Mock;
let send: jest.Mock;
let forgotPasswordRun: jest.SpiedFunction<ForgotPasswordUseCase["run"]>;
let loggerError: jest.Mock;
let guard: jest.Mock<
  (scope: string) => (req: unknown, res: unknown, next: () => void) => void
>;
let guardExecution: jest.Mock;
let controller: AuthController;
let dependencyResolver: { get: (token: string) => unknown };
const requestedEmail = "Sensitive.User@example.com";
const issuedCode = "00987654";
const mockContainer = {
  get(token: string) {
    return dependencyResolver.get(token);
  },
};

jest.unstable_mockModule("@modules/auth/infrastructure/container.ts", () => ({
  default: mockContainer,
}));

const { AuthRoutes } = await import("@modules/auth/presentation/route.ts");

function setup() {
  mode = {
    ip: "allow",
    email: "allow",
    issue: "issued",
    mail: "success",
  };
  admitForgotIp = jest.fn(async () => {
    await Promise.resolve();
    if (mode.ip === "throw") {
      throw new Error("private IP limiter error");
    }
    if (mode.ip === "fail") {
      return Result.fail(new Error("private IP error"));
    }
    return Result.success(
      mode.ip === "deny"
        ? { allowed: false, retryAfterSeconds: 37 }
        : { allowed: true }
    );
  });
  admitEmail = jest.fn(async () => {
    await Promise.resolve();
    if (mode.email === "fail") {
      return Result.fail(new Error("private email error"));
    }
    return Result.success(
      mode.email === "deny"
        ? { allowed: false, retryAfterSeconds: 41 }
        : { allowed: true }
    );
  });
  issue = jest.fn(async () => {
    await Promise.resolve();
    if (mode.issue === "throw") {
      throw new Error(`private issue error ${requestedEmail} ${issuedCode}`);
    }
    if (mode.issue === "fail") {
      return Result.fail(new Error("private issue result"));
    }
    return Result.success<IssueOutcome, Error>(
      mode.issue === "issued"
        ? { kind: "issued", code: "00987654" }
        : { kind: "not-issued" }
    );
  });
  send = jest.fn(async () => {
    await Promise.resolve();
    if (mode.mail === "throw") {
      throw new Error(`private mail error ${requestedEmail} ${issuedCode}`);
    }
    return mode.mail === "fail"
      ? Result.fail(new Error("mailer already logged"))
      : Result.success(undefined);
  });
  loggerError = jest.fn();
  guardExecution = jest.fn();
  guard = jest.fn(
    (_scope: string) => (_req: unknown, _res: unknown, next: () => void) => {
      guardExecution();
      next();
    }
  );

  const useCase = new ForgotPasswordUseCase(
    { admitEmail } as unknown as PasswordResetRateLimiter,
    { issue } as unknown as PasswordResetRepository,
    { send } as unknown as PasswordResetMailer,
    { error: loggerError } as unknown as Logger
  );
  forgotPasswordRun = jest.spyOn(useCase, "run");
  controller = new AuthController(
    {} as never,
    {} as never,
    {} as never,
    useCase
  );
  dependencyResolver = {
    get(token: string) {
      if (token === "AuthController") {
        return controller;
      }
      if (token === "AuthMiddleware") {
        return { require: guard };
      }
      if (token === "PasswordResetRateLimiter") {
        return { admitForgotIp };
      }
      throw new Error(`Unexpected dependency: ${token}`);
    },
  };
  const app = express();
  app.use(express.json());
  app.use("/api/auth", new AuthRoutes().router);
  app.use(errorMiddleware);
  return app;
}

describe("POST /api/auth/forgot-password real route", () => {
  it.each([
    ["issued and mailed", { issue: "issued", mail: "success" }],
    ["not issued", { issue: "not-issued" }],
    ["email quota denied", { email: "deny" }],
    ["expected issuance failure", { issue: "fail" }],
    ["unexpected issuance throw", { issue: "throw" }],
    ["expected mail failure", { mail: "fail" }],
    ["unexpected mail throw", { mail: "throw" }],
  ] as const)("returns the same 202 for %s", async (_name, overrides) => {
    const app = setup();
    Object.assign(mode, overrides);
    const response = await request(app)
      .post("/api/auth/forgot-password")
      .send({ email: requestedEmail, ignored: "payload" });

    expect(response.status).toBe(202);
    expect(response.body).toEqual({
      status: "success",
      message:
        "If the account is eligible, you will receive a password reset email.",
    });
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(JSON.stringify(response.body)).not.toContain(issuedCode);
    expect(admitEmail).toHaveBeenCalledWith(requestedEmail);
    expect(forgotPasswordRun).toHaveBeenCalledWith({
      email: requestedEmail,
    });
    if (mode.email === "deny") {
      expect(response.headers["retry-after"]).toBeUndefined();
      expect(issue).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    }
    if (mode.email === "allow" && mode.issue === "issued") {
      expect(issue).toHaveBeenCalledTimes(1);
      expect(issue).toHaveBeenCalledWith(requestedEmail);
      expect(send).toHaveBeenCalledWith(requestedEmail, issuedCode);
    }
    if (
      mode.issue === "not-issued" ||
      mode.issue === "fail" ||
      mode.issue === "throw"
    ) {
      expect(send).not.toHaveBeenCalled();
    }
    if (mode.issue === "throw") {
      expect(loggerError.mock.calls).toEqual([
        ["password_reset_issuance_unexpected_failure"],
      ]);
    } else if (mode.mail === "throw") {
      expect(loggerError.mock.calls).toEqual([
        ["password_reset_mail_unexpected_failure"],
      ]);
    } else {
      expect(loggerError).not.toHaveBeenCalled();
    }
    const serializedLogs = JSON.stringify(loggerError.mock.calls);
    expect(serializedLogs).not.toContain(requestedEmail);
    expect(serializedLogs).not.toContain(issuedCode);
    expect(serializedLogs).not.toContain("private issue error");
    expect(serializedLogs).not.toContain("private mail error");
    expect(serializedLogs).not.toContain("private email error");
    expect(guard).toHaveBeenCalledWith("access");
    expect(guardExecution).not.toHaveBeenCalled();
  });

  it("admits IP before schema validation, then returns no-store 400", async () => {
    const app = setup();
    const response = await request(app)
      .post("/api/auth/forgot-password")
      .send({ email: "invalid" });
    expect(response.status).toBe(400);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(admitForgotIp).toHaveBeenCalledTimes(1);
    expect(admitEmail).not.toHaveBeenCalled();
  });

  it("returns 429 with Retry-After before controller for denied IP", async () => {
    const app = setup();
    mode.ip = "deny";
    const response = await request(app)
      .post("/api/auth/forgot-password")
      .send({ email: "valid@example.com" });
    expect(response.status).toBe(429);
    expect(response.headers["retry-after"]).toBe("37");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(admitEmail).not.toHaveBeenCalled();
  });

  it("returns 503 on IP or email admission failure", async () => {
    const ipApp = setup();
    mode.ip = "fail";
    const ipResponse = await request(ipApp)
      .post("/api/auth/forgot-password")
      .send({ email: "valid@example.com" });
    expect(ipResponse.status).toBe(503);
    expect(ipResponse.headers["cache-control"]).toBe("no-store");
    expect(admitEmail).not.toHaveBeenCalled();

    const emailApp = setup();
    mode.email = "fail";
    const emailResponse = await request(emailApp)
      .post("/api/auth/forgot-password")
      .send({ email: "valid@example.com" });
    expect(emailResponse.status).toBe(503);
    expect(emailResponse.headers["cache-control"]).toBe("no-store");
    expect(issue).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("preserves existing standard parser behavior before no-store and IP", async () => {
    const malformedApp = setup();
    const malformed = await request(malformedApp)
      .post("/api/auth/forgot-password")
      .set("Content-Type", "application/json")
      .send('{"email":');
    expect(malformed.status).toBeGreaterThanOrEqual(400);
    expect(malformed.headers["cache-control"]).toBeUndefined();
    expect(admitForgotIp).not.toHaveBeenCalled();

    const oversizedApp = setup();
    const oversized = await request(oversizedApp)
      .post("/api/auth/forgot-password")
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ padding: "x".repeat(102_400) }));
    expect(oversized.status).toBeGreaterThanOrEqual(400);
    expect(oversized.headers["cache-control"]).toBeUndefined();
    expect(admitForgotIp).not.toHaveBeenCalled();
  });

  it("passes unexpected IP throws to the existing 500 handler", async () => {
    const app = setup();
    mode.ip = "throw";
    const response = await request(app)
      .post("/api/auth/forgot-password")
      .send({ email: "valid@example.com" });
    expect(response.status).toBe(500);
    expect(admitEmail).not.toHaveBeenCalled();
    expect(issue).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});
