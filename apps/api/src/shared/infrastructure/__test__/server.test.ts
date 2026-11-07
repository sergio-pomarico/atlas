import { once } from "node:events";
import { get } from "node:http";
import { describe, expect, it } from "@jest/globals";
import { Server } from "@shared/infrastructure/server.ts";

describe("Server lifecycle", () => {
  it("waits for an active request before stopping", async () => {
    const server = new Server(0);
    let completeRequest: (() => void) | undefined;
    const requestStarted = new Promise<void>((resolve) => {
      server.app.get("/slow", (_request, response) => {
        completeRequest = () => response.end();
        resolve();
      });
    });

    server.start();
    await once(server.http, "listening");
    const address = server.http.address();
    if (!address || typeof address === "string") {
      throw new Error("Server did not bind to a TCP port.");
    }

    const responseFinished = new Promise<void>((resolve, reject) => {
      get(`http://127.0.0.1:${address.port}/slow`, (response) => {
        response.resume();
        response.on("end", resolve);
      }).on("error", reject);
    });
    await requestStarted;

    let stopped = false;
    const stopping = server.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);

    completeRequest?.();
    await stopping;
    await responseFinished;
    await expect(server.stop()).resolves.toBeUndefined();
  });
});
