import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";

const mockInitializeSharedServices = jest.fn<() => Promise<void>>();
const mockDisconnectSharedServices = jest.fn<() => Promise<void>>();
const mockServerConstructor = jest.fn();
const mockServerStart = jest.fn();
const mockServerStop = jest.fn<() => Promise<void>>();
const mockLoggerError = jest.fn();
const mockGet = jest.fn(() => ({ error: mockLoggerError }));

jest.unstable_mockModule("@shared/infrastructure/container.ts", () => ({
  default: { get: mockGet },
  disconnectSharedServices: mockDisconnectSharedServices,
  initializeSharedServices: mockInitializeSharedServices,
}));
jest.unstable_mockModule("@shared/infrastructure/server.ts", () => ({
  Server: class {
    constructor() {
      mockServerConstructor();
    }

    start = mockServerStart;
    stop = mockServerStop;
  },
}));
jest.unstable_mockModule("@shared/utils/config.ts", () => ({
  envConfig: () => ({ port: 3000 }),
}));

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("application shutdown", () => {
  const handlers = new Map<string, () => void>();
  let onSpy: jest.SpiedFunction<typeof process.on>;
  let exitSpy: jest.SpiedFunction<typeof process.exit>;

  beforeEach(() => {
    jest.resetModules();
    handlers.clear();
    mockInitializeSharedServices.mockResolvedValue();
    mockDisconnectSharedServices.mockResolvedValue();
    mockServerStop.mockResolvedValue();
    onSpy = jest.spyOn(process, "on").mockImplementation(((
      event: string | symbol,
      listener: () => void
    ) => {
      handlers.set(String(event), listener);
      return process;
    }) as typeof process.on);
    exitSpy = jest
      .spyOn(process, "exit")
      .mockImplementation(
        ((_: number | string | null | undefined) => undefined) as never
      );
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("constructs and starts the server only after shared initialization", async () => {
    let initialize: (() => void) | undefined;
    mockInitializeSharedServices.mockReturnValue(
      new Promise((resolve) => {
        initialize = resolve;
      })
    );

    await import("../app.ts");
    expect(onSpy).not.toHaveBeenCalled();

    initialize?.();
    await flush();

    expect(mockServerConstructor).toHaveBeenCalledTimes(1);
    expect(mockServerStart).toHaveBeenCalledTimes(1);
    expect(handlers.get("SIGINT")).toEqual(expect.any(Function));
    expect(handlers.get("SIGTERM")).toEqual(expect.any(Function));
  });

  it("stops HTTP before shared resources and exits successfully", async () => {
    await import("../app.ts");
    await flush();

    handlers.get("SIGTERM")?.();
    await flush();

    const serverStopCallOrder = mockServerStop.mock.invocationCallOrder[0];
    const disconnectCallOrder =
      mockDisconnectSharedServices.mock.invocationCallOrder[0];
    expect(serverStopCallOrder).toBeDefined();
    expect(disconnectCallOrder).toBeDefined();
    if (
      serverStopCallOrder === undefined ||
      disconnectCallOrder === undefined
    ) {
      throw new Error("Shutdown call order was not recorded.");
    }
    expect(serverStopCallOrder).toBeLessThan(disconnectCallOrder);
    expect(mockDisconnectSharedServices).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it("deduplicates shutdown signals", async () => {
    let stop: (() => void) | undefined;
    mockServerStop.mockReturnValue(
      new Promise((resolve) => {
        stop = resolve;
      })
    );
    await import("../app.ts");
    await flush();

    handlers.get("SIGINT")?.();
    handlers.get("SIGTERM")?.();
    expect(mockServerStop).toHaveBeenCalledTimes(1);

    stop?.();
    await flush();

    expect(mockDisconnectSharedServices).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it("exits unsuccessfully after continuing resource cleanup following an HTTP failure", async () => {
    mockServerStop.mockRejectedValue(new Error("HTTP close failed."));
    await import("../app.ts");
    await flush();

    handlers.get("SIGINT")?.();
    await flush();

    expect(mockDisconnectSharedServices).toHaveBeenCalledTimes(1);
    expect(mockLoggerError).toHaveBeenCalledWith(
      "Application shutdown failed."
    );
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it("forces an unsuccessful exit when shutdown exceeds the total deadline", async () => {
    jest.useFakeTimers();
    mockServerStop.mockReturnValue(new Promise(() => undefined));
    await import("../app.ts");
    await flush();

    handlers.get("SIGTERM")?.();
    await jest.advanceTimersByTimeAsync(5000);

    expect(mockLoggerError).toHaveBeenCalledWith(
      "Application shutdown timed out."
    );
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it("cleans up and exits unsuccessfully when shared initialization fails", async () => {
    mockInitializeSharedServices.mockRejectedValue(
      new Error("Initialization failed.")
    );

    await import("../app.ts");
    await flush();

    expect(onSpy).not.toHaveBeenCalled();
    expect(mockDisconnectSharedServices).toHaveBeenCalledTimes(1);
    expect(mockLoggerError).toHaveBeenCalledWith("Application startup failed.");
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(mockServerConstructor).not.toHaveBeenCalled();
    expect(mockDisconnectSharedServices).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});
