import { afterEach, describe, expect, mock, test } from "bun:test";

type CookieCall = {
  name: string;
  options: Record<string, unknown>;
  value: string;
};

type JsonCall = {
  body: unknown;
  init: { status?: number } | undefined;
};

const cookieCalls: CookieCall[] = [];
const jsonCalls: JsonCall[] = [];
const env = process.env as Record<string, string | undefined>;
const originalNodeEnv = env.NODE_ENV;

const originalDemoMode = env.FROST_DEMO_MODE;

function setNodeEnv(value: string | undefined) {
  if (value === undefined) {
    delete env.NODE_ENV;
    return;
  }
  env.NODE_ENV = value;
}

function setDemoMode(value: string | undefined) {
  if (value === undefined) {
    delete env.FROST_DEMO_MODE;
    return;
  }
  env.FROST_DEMO_MODE = value;
}

function resetState() {
  cookieCalls.length = 0;
  jsonCalls.length = 0;
}

mock.module("next/server", () => ({
  NextResponse: {
    json: function json(body: unknown, init?: { status?: number }) {
      jsonCalls.push({ body, init });
      return {
        body,
        init,
        cookies: {
          set: function set(
            name: string,
            value: string,
            options: Record<string, unknown>,
          ) {
            cookieCalls.push({ name, options, value });
          },
        },
      };
    },
  },
}));

async function callLogoutRoute(
  url = "https://frost.example.com/api/auth/logout",
  headers?: HeadersInit,
) {
  const { POST } = await import("./route");
  return POST(new Request(url, { method: "POST", headers }));
}

afterEach(() => {
  resetState();
  setNodeEnv(originalNodeEnv);
  setDemoMode(originalDemoMode);
});

describe("logout route", () => {
  test("clears session cookie with secure true over HTTPS in production", async () => {
    setNodeEnv("production");
    setDemoMode(undefined);

    await callLogoutRoute("https://frost.example.com/api/auth/logout");

    expect(jsonCalls).toHaveLength(1);
    expect(jsonCalls[0]?.body).toEqual({ success: true });
    expect(cookieCalls).toHaveLength(1);
    expect(cookieCalls[0]).toEqual({
      name: "frost_session",
      options: {
        httpOnly: true,
        maxAge: 0,
        path: "/",
        sameSite: "lax",
        secure: true,
      },
      value: "",
    });
  });

  test("sets secure false over HTTP in production so cookie clears", async () => {
    setNodeEnv("production");
    setDemoMode(undefined);

    await callLogoutRoute("http://127.0.0.1:3000/api/auth/logout");

    expect(cookieCalls).toHaveLength(1);
    expect(cookieCalls[0]?.options.secure).toBe(false);
    expect(cookieCalls[0]?.options.sameSite).toBe("lax");
  });

  test("sets secure false outside production", async () => {
    setNodeEnv("development");
    setDemoMode(undefined);

    await callLogoutRoute("https://localhost:3000/api/auth/logout");

    expect(cookieCalls).toHaveLength(1);
    expect(cookieCalls[0]?.options.secure).toBe(false);
  });
});
