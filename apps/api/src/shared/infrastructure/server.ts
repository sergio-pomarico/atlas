import type {
  Server as HTTPServer,
  IncomingMessage,
  ServerResponse,
} from "node:http";
import { createServer } from "node:http";
import { corsMiddleware } from "@shared/infrastructure/middlewares/cors.ts";
import errorMiddleware from "@shared/infrastructure/middlewares/error.ts";
import requestIDMiddleware from "@shared/infrastructure/middlewares/request-id.ts";
import { AppRoutes } from "@shared/infrastructure/routes.ts";
import cookieParser from "cookie-parser";
import express, { type Application } from "express";

export class Server {
  private listener: HTTPServer<
    typeof IncomingMessage,
    typeof ServerResponse
  > | null = null;

  readonly app: Application = express();
  private readonly port: number;

  http: HTTPServer;

  constructor(port: number) {
    this.app.use(corsMiddleware);
    this.app.use(express.json());
    this.app.use(requestIDMiddleware);
    this.app.use(express.urlencoded({ extended: true }));
    this.app.use(cookieParser());
    this.app.use("/api", new AppRoutes().router);
    this.app.use(errorMiddleware);
    this.http = createServer(this.app);
    this.port = port;
  }

  start() {
    this.listener = this.http.listen(this.port, () => {
      console.info(`🚀 server run on port ${this.port}`);
    });
  }

  async stop(): Promise<void> {
    if (!this.listener) {
      return;
    }

    const listener = this.listener;
    await new Promise<void>((resolve, reject) => {
      listener.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
    this.listener = null;
  }
}
