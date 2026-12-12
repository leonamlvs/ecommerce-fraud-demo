export const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const stages = ["prepare", "seed", "activate"] as const;
export const products = ["ecommerce", "fraudEngine"] as const;
export type Stage = (typeof stages)[number];
export type Product = (typeof products)[number];
export type Role = "participant" | "viewer";
export type State =
  "PROVISIONING" | "READY" | "RESETTING" | "RESET_FAILED" | "EXPIRED";
export class Problem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly retryAfter?: number,
  ) {
    super(code);
  }
}
export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function loopback(value: string, protocol: string) {
  const url = new URL(value);
  if (url.protocol !== protocol || url.hostname !== "127.0.0.1" || url.hash) {
    throw new Error("A loopback configuration is required");
  }
  return url;
}
