import { describe, expect, it } from "@jest/globals";
import AppError from "@shared/domain/errors/app.ts";
import { ErrorCode } from "@shared/domain/errors/code.ts";
import errorMiddleware from "@shared/infrastructure/middlewares/error.ts";
import { noStore } from "@shared/infrastructure/middlewares/no-store.ts";
import express from "express";
import request from "supertest";

function createApp(afterNoStore: express.RequestHandler) {
  const app = express();
  app.get("/", noStore, afterNoStore);
  app.use(errorMiddleware);
  return app;
}

describe("noStore", () => {
  it("sets exactly no-store and continues without a rate limiter", async () => {
    const response = await request(
      createApp((_req, res) => res.sendStatus(204))
    ).get("/");

    expect(response.status).toBe(204);
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("replaces a previously cacheable header", async () => {
    const app = express();
    app.get(
      "/",
      (_req, res, next) => {
        res.setHeader("Cache-Control", "public, max-age=3600");
        next();
      },
      noStore,
      (_req, res) => res.sendStatus(204)
    );

    const response = await request(app).get("/");

    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("keeps the header when a later middleware delegates an error", async () => {
    const response = await request(
      createApp((_req, _res, next) =>
        next(new AppError("bad", "bad", ErrorCode.BAD_REQUEST, "error", 400))
      )
    ).get("/");

    expect(response.status).toBe(400);
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("can protect a successful sensitive response independently", async () => {
    const response = await request(
      createApp((_req, res) => res.json({ ok: true }))
    ).get("/");

    expect(response.body).toEqual({ ok: true });
    expect(response.headers["cache-control"]).toBe("no-store");
  });
});
