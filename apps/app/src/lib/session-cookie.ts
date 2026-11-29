export interface SessionCookieOptions {
  httpOnly: true;
  secure: boolean;
  sameSite: "none" | "lax";
  maxAge: number;
  path: "/";
}

export function getSessionCookieOptions(
  request: Request,
  demoMode: boolean,
  maxAge: number,
): SessionCookieOptions {
  const forwardedProto = request.headers.get("x-forwarded-proto");
  const isHttpsRequest =
    forwardedProto === "https" || request.url.startsWith("https://");
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV !== "development" && isHttpsRequest,
    sameSite: demoMode ? "none" : "lax",
    maxAge,
    path: "/",
  };
}
