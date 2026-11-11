import { forgotPasswordSchema } from "@atlas/schemas/lib/auth/forgot-password.ts";
import { describe, expect, it, jest } from "@jest/globals";
import { Result } from "@shared/domain/result.ts";
import errorMiddleware from "@shared/infrastructure/middlewares/error.ts";
import { noStore } from "@shared/infrastructure/middlewares/no-store.ts";
import {
  type AdmitIp,
  rateLimitByIp,
} from "@shared/infrastructure/middlewares/rate-limit-by-ip.ts";
import { schemaValidation } from "@shared/infrastructure/middlewares/validation.ts";
import express from "express";
import request from "supertest";

function createContractApp(
  admit: AdmitIp,
  onSentinel?: (email: string) => void
) {
  const app = express();
  app.use(express.json());
  app.post(
    "/api/auth/forgot-password",
    noStore,
    rateLimitByIp(admit),
    schemaValidation(forgotPasswordSchema),
    (req, res) => {
      onSentinel?.(req.body.email);
      res.status(204).end();
    }
  );
  app.use(errorMiddleware);
  return app;
}

describe("forgot-password HTTP contract", () => {
  it("accepts a valid email and preserves its exact casing", async () => {
    const admit = jest
      .fn<AdmitIp>()
      .mockResolvedValue(Result.success({ allowed: true }));
    const onSentinel = jest.fn();

    const response = await request(createContractApp(admit, onSentinel))
      .post("/api/auth/forgot-password")
      .send({ email: "Usuario@example.com" });

    expect(response.status).toBe(204);
    expect(onSentinel).toHaveBeenCalledWith("Usuario@example.com");
  });

  it.each([
    {},
    { email: null },
    { email: 123 },
    { email: "invalid" },
  ])("returns 400 after admitting an invalid payload: %j", async (body) => {
    const admit = jest
      .fn<AdmitIp>()
      .mockResolvedValue(Result.success({ allowed: true }));

    const response = await request(createContractApp(admit))
      .post("/api/auth/forgot-password")
      .send(body);

    expect(response.status).toBe(400);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(admit).toHaveBeenCalledTimes(1);
  });

  it("rejects email whitespace rather than normalizing identity", async () => {
    const admit = jest
      .fn<AdmitIp>()
      .mockResolvedValue(Result.success({ allowed: true }));

    const response = await request(createContractApp(admit))
      .post("/api/auth/forgot-password")
      .send({ email: " usuario@example.com " });

    expect(response.status).toBe(400);
    expect(admit).toHaveBeenCalledTimes(1);
  });

  it("rejects IP quota before validating an invalid payload", async () => {
    const admit = jest
      .fn<AdmitIp>()
      .mockResolvedValue(
        Result.success({ allowed: false, retryAfterSeconds: 42 })
      );

    const response = await request(createContractApp(admit))
      .post("/api/auth/forgot-password")
      .send({ email: "invalid" });

    expect(response.status).toBe(429);
    expect(response.headers["retry-after"]).toBe("42");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body.error.code).toBe("TOO_MANY_REQUESTS");
  });

  it("returns 503 before validating when the limiter is unavailable", async () => {
    const admit = jest
      .fn<AdmitIp>()
      .mockResolvedValue(Result.fail(new Error("limiter unavailable")));

    const response = await request(createContractApp(admit))
      .post("/api/auth/forgot-password")
      .send({ email: "invalid" });

    expect(response.status).toBe(503);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body.error.code).toBe("SERVICE_UNAVAILABLE");
  });
});
