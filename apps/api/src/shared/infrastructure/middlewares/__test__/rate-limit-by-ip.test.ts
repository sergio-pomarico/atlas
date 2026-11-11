import { describe, expect, it, jest } from "@jest/globals";
import { Result } from "@shared/domain/result.ts";
import errorMiddleware from "@shared/infrastructure/middlewares/error.ts";
import {
  type AdmitIp,
  rateLimitByIp,
} from "@shared/infrastructure/middlewares/rate-limit-by-ip.ts";
import express from "express";
import request from "supertest";

function createApp(
  admit: AdmitIp,
  handler: express.RequestHandler = (_req, res) => res.sendStatus(204)
) {
  const app = express();
  app.post("/", rateLimitByIp(admit), handler);
  app.use(errorMiddleware);
  return app;
}

describe("rateLimitByIp", () => {
  it("continues once when the IP is admitted", async () => {
    const admit = jest
      .fn<AdmitIp>()
      .mockResolvedValue(Result.success({ allowed: true }));
    let handlerCalls = 0;
    const handler: express.RequestHandler = (_req, res) => {
      handlerCalls += 1;
      res.sendStatus(204);
    };

    const response = await request(createApp(admit, handler)).post("/");

    expect(response.status).toBe(204);
    expect(admit).toHaveBeenCalledTimes(1);
    expect(handlerCalls).toBe(1);
  });

  it("delegates a rejection as 429 and preserves Retry-After", async () => {
    const admit = jest
      .fn<AdmitIp>()
      .mockResolvedValue(
        Result.success({ allowed: false, retryAfterSeconds: 42 })
      );

    const response = await request(createApp(admit)).post("/");

    expect(response.status).toBe(429);
    expect(response.headers["retry-after"]).toBe("42");
    expect(response.body).toMatchObject({
      message: "Too many requests",
      error: { code: "TOO_MANY_REQUESTS" },
    });
  });

  it("delegates expected limiter failures as generic 503 responses", async () => {
    const admit = jest
      .fn<AdmitIp>()
      .mockResolvedValue(Result.fail(new Error("private limiter failure")));
    let handlerCalls = 0;
    const handler: express.RequestHandler = () => {
      handlerCalls += 1;
    };

    const response = await request(createApp(admit, handler)).post("/");

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      status: "error",
      message: "internal server error",
      error: {
        code: "SERVICE_UNAVAILABLE",
        description: "An unexpected error has occurred",
      },
    });
    expect(JSON.stringify(response.body)).not.toContain(
      "private limiter failure"
    );
    expect(handlerCalls).toBe(0);
  });

  it("uses the socket IP rather than a client-controlled forwarding header", async () => {
    const admit = jest
      .fn<AdmitIp>()
      .mockResolvedValue(Result.success({ allowed: true }));

    await request(createApp(admit))
      .post("/")
      .set("X-Forwarded-For", "203.0.113.25");

    expect(admit).toHaveBeenCalledWith(
      expect.not.stringMatching("203.0.113.25")
    );
  });

  it('passes "unknown" when req.ip is unavailable', async () => {
    const admit = jest
      .fn<AdmitIp>()
      .mockResolvedValue(Result.success({ allowed: true }));
    const next = jest.fn();

    await rateLimitByIp(admit)(
      {} as express.Request,
      {} as express.Response,
      next
    );

    expect(admit).toHaveBeenCalledWith("unknown");
    expect(next).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledWith();
  });

  it("delegates unexpected callback rejections as internal errors", async () => {
    const admit = jest
      .fn<AdmitIp>()
      .mockRejectedValue(new Error("unexpected private failure"));
    let handlerCalls = 0;
    const handler: express.RequestHandler = () => {
      handlerCalls += 1;
    };

    const response = await request(createApp(admit, handler)).post("/");

    expect(response.status).toBe(500);
    expect(JSON.stringify(response.body)).not.toContain(
      "unexpected private failure"
    );
    expect(handlerCalls).toBe(0);
  });
});
