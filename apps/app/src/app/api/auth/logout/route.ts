import { NextResponse } from "next/server";
import { isDemoMode } from "@/lib/demo-mode";
import { getSessionCookieOptions } from "@/lib/session-cookie";

export async function POST(request: Request) {
  const response = NextResponse.json({ success: true });

  response.cookies.set(
    "frost_session",
    "",
    getSessionCookieOptions(request, isDemoMode(), 0),
  );

  return response;
}
