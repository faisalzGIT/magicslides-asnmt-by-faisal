import { NextResponse } from "next/server";

export async function GET() {
  return NextResponse.json({
    status: "ok",
    openaiApiKeyPresent: Boolean(process.env.OPENAI_API_KEY),
    openaiModel: process.env.OPENAI_MODEL || "gpt-3.5-turbo",
    nextAuthSecretPresent: Boolean(process.env.NEXTAUTH_SECRET),
  });
}
