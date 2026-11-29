import { afterEach, describe, expect, test } from "bun:test";
import { getSessionCookieOptions } from "./session-cookie";

const env = process.env as Record<string, string | undefined>;
const originalNodeEnv = env.NODE_ENV;

afterEach(() => {
  if (originalNodeEnv === undefined) {
    delete env.NODE_ENV;
  } else {
    env.NODE_ENV = originalNodeEnv;
  }
});

describe("getSessionCookieOptions", () => {
  test("sets secure true and lax over HTTPS in production", () => {
    env.NODE_ENV = "production";
    const req = new Request("https://frost.example.com/api/auth/logout");
    expect(getSessionCookieOptions(req, false, 0)).toEqual({
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      maxAge: 0,
      path: "/",
    });
  });

  test("sets secure false over HTTP in production", () => {
    env.NODE_ENV = "production";
    const req = new Request("http://127.0.0.1:3000/api/auth/logout");
    expect(getSessionCookieOptions(req, false, 0).secure).toBe(false);
  });

  test("uses x-forwarded-proto https in production", () => {
    env.NODE_ENV = "production";
    const req = new Request("http://127.0.0.1:3000/api/auth/logout", {
      headers: { "x-forwarded-proto": "https" },
    });
    expect(getSessionCookieOptions(req, false, 0).secure).toBe(true);
  });

  test("sets sameSite none in demo mode", () => {
    env.NODE_ENV = "production";
    const req = new Request("https://demo.frost.build/api/auth/logout");
    expect(getSessionCookieOptions(req, true, 0).sameSite).toBe("none");
  });

  test("sets secure false in development even over HTTPS", () => {
    env.NODE_ENV = "development";
    const req = new Request("https://localhost:3000/api/auth/logout");
    expect(getSessionCookieOptions(req, false, 0).secure).toBe(false);
  });
});
