import { z } from "zod";
export const memberSchema = z
  .object({
    key: z.string().min(1).max(100),
    org_id: z.string().min(1).max(100),
    scope: z.enum(["buyer", "supplier"]),
    name: z.string().min(1).max(120),
  })
  .strict();
export const membershipsSchema = z.record(z.string(), z.array(memberSchema));
export const integrationsSchema = z.record(
  z.string(),
  z
    .object({ client_id: z.string().min(1), client_secret: z.string().min(1) })
    .strict(),
);
const text = z.string().trim().min(1).max(30000);
export const createSchema = z
  .object({
    supplier_org_id: text,
    buyer_mandate: text,
    buyer_opening_ask: z.string().max(30000).optional(),
    buyer_name: z.string().max(100).optional(),
    supplier_name: z.string().max(100).optional(),
    max_rounds: z.number().int().min(1).max(10),
    part_number: z.string().max(200).optional(),
    item_specification: z.string().max(10000).optional(),
    agreement_start_date: z.iso.date().optional(),
    unit_weight_lb: z.number().positive().optional(),
  })
  .strict();
export const quoteSchema = z
  .object({
    supplier_mandate: text,
    supplier_opening_quote: text,
    supplier_signatory: z.string().max(120).optional(),
  })
  .strict();
export const decisionSchema = z.discriminatedUnion("decision", [
  z
    .object({
      decision: z.literal("approve"),
      comment: z.string().max(4000).optional(),
    })
    .strict(),
  z
    .object({
      decision: z.literal("renegotiate"),
      comment: z.string().max(4000).optional(),
      updated_mandate: text,
    })
    .strict(),
]);
export class AppError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export function authorizeMember(policy, userId, key) {
  const members = policy[userId] ?? [];
  const member = members.find((x) => x.key === key);
  if (!member)
    throw new AppError(
      403,
      "membership_required",
      "You do not have access to this workspace.",
    );
  return member;
}
export function safeId(value) {
  if (!/^[a-zA-Z0-9_-]{1,160}$/.test(value ?? ""))
    throw new AppError(400, "invalid_id", "Invalid requisition identifier.");
  return value;
}
export function safeOrigin(raw, allowLocal = false) {
  const url = new URL(raw);
  if (
    (url.protocol !== "https:" &&
      !(
        allowLocal &&
        url.protocol === "http:" &&
        ["localhost", "127.0.0.1"].includes(url.hostname)
      )) ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  )
    throw new Error(
      "Configure an HTTPS origin (localhost HTTP is supported in development).",
    );
  return url.origin;
}
export const idempotencySchema = z.uuid();
