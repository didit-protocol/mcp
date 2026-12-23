import { checkRequest } from "../config";
import type { RegisteredTool } from "./registry";
import { ORG_APP_PROPS } from "../orgapp";

// The Phone API's reads that stand on their own.

export async function validatePhone(data: Record<string, any>): Promise<any> {
  return checkRequest("/phone/validate/", data);
}

// ── The phone tools (tools/registry.ts) ──────────────────────────────────
export const PHONE_TOOLS: readonly RegisteredTool[] = [
  {
    def: {
      name: "didit_phone_validate",
      description: "Check that a phone number is well formed and get it in E.164 and national format, with its country. Free; contacts nobody.",
      inputSchema: {
        type: "object" as const,
        properties: {
          ...ORG_APP_PROPS,
          phone_number: { type: "string", description: "International (+34600000012), or national with country" },
          country: { type: "string", description: "ISO 3166-1 alpha-2, for a national number" },
        },
        required: ["phone_number"],
      },
    },
    access: "read",
    permission: "create:sessions", // POST …/apis/phone/validate/ → PhoneValidateProxyAPIView
    run: ({ phone_number, country }) => validatePhone({ phone_number, country }),
  },
];
