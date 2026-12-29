import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { serverUrl, spaceRequest } from "./space-client";

describe("which space servers the CLI may reach", () => {
  it("allows https anywhere and http only on loopback", () => {
    expect(serverUrl("https://spaces.example.com").host).toBe("spaces.example.com");
    expect(serverUrl("http://127.0.0.1:41730").port).toBe("41730");
    expect(serverUrl("http://localhost:41730").hostname).toBe("localhost");
    expect(() => serverUrl("http://spaces.example.com")).toThrow(/https/);
    expect(() => serverUrl("http://192.168.1.4:41730")).toThrow(/https/);
    expect(() => serverUrl("ftp://spaces.example.com")).toThrow(/https/);
  });

  it("refuses a missing URL and a token in the URL", () => {
    expect(() => serverUrl(undefined)).toThrow(/SECONDARY_SPACE_URL/);
    expect(() => serverUrl("https://ana:secret@spaces.example.com")).toThrow(/SECONDARY_SPACE_TOKEN/);
  });
});

describe("a server that stops halfway", () => {
  it("is a timeout when the body never finishes, not an unhandled error", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"sources": [');
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const url = serverUrl(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      await expect(spaceRequest({ url, token: "invented-token", timeoutMs: 200 }, "GET", "v1/me")).rejects.toMatchObject({ name: "SpaceError", code: "timeout" });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
