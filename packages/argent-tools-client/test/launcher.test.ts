import { describe, expect, it } from "vitest";
import { AUTH_TOKEN_ENV, buildToolsServerEnv } from "../src/launcher.js";

describe("buildToolsServerEnv", () => {
  const paths = {
    bundlePath: "/pkg/dist/tool-server.cjs",
    simulatorServerDir: "/pkg/bin",
    nativeDevtoolsDir: "/pkg/dylibs",
  };

  it("passes packaged runtime asset paths and the auth token into the spawned tool-server's env", () => {
    const env = buildToolsServerEnv(paths, 43123, { TEST_VAR: "1" }, { token: "fake-token" });

    expect(env.ARGENT_PORT).toBe("43123");
    expect(env.TEST_VAR).toBe("1");
    expect(env[AUTH_TOKEN_ENV]).toBe("fake-token");
    expect(env.ARGENT_SIMULATOR_SERVER_DIR).toBe(paths.simulatorServerDir);
    expect(env.ARGENT_NATIVE_DEVTOOLS_DIR).toBe(paths.nativeDevtoolsDir);
  });

  it("keeps the launching caller’s cloud credentials out of the shared server environment", () => {
    const env = buildToolsServerEnv(paths, 43123, {
      ARGENT_CLOUD_API_KEY: "invited",
      ARGENT_CLOUD_URL: "https://example.test",
    });
    expect(env).not.toHaveProperty("ARGENT_CLOUD_API_KEY");
    expect(env).not.toHaveProperty("ARGENT_CLOUD_URL");
  });

  it("clears an inherited ARGENT_AUTH_TOKEN when spawned without a token (--no-auth)", () => {
    const env = buildToolsServerEnv(
      paths,
      43123,
      { [AUTH_TOKEN_ENV]: "developer-exported", TEST_VAR: "1" },
      {}
    );

    expect(env[AUTH_TOKEN_ENV]).toBe("");
  });

  it("exports the minted token over an inherited ARGENT_AUTH_TOKEN", () => {
    const env = buildToolsServerEnv(
      paths,
      43123,
      { [AUTH_TOKEN_ENV]: "developer-exported" },
      { token: "minted" }
    );

    expect(env[AUTH_TOKEN_ENV]).toBe("minted");
  });
});
