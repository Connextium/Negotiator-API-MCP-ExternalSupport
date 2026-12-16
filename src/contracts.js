import { z } from 'zod';
import { HttpError } from './errors.js';
import { isAllowedCallbackUrl } from './webhooks.js';

const text = z.string().refine((value) => !value.includes('\0'), 'Must not contain a null character.');
const requiredText = text.refine((value) => value.trim().length > 0, 'Must not be blank.');

export const requisitionId = requiredText;
export const idempotencyKey = z.guid();
const flowRunIdMessage = 'VALIDATION_ERROR: flow_run_id must contain 1 to 256 characters without null characters.';
export const flowRunId = z.string({ error: flowRunIdMessage })
  .refine((value) => /^[^\0\uD800-\uDFFF]{1,256}$/u.test(value), flowRunIdMessage)
  .meta({ minLength: 1, maxLength: 256 })
  .describe('The opaque ID of the Quick flow run.');
export const status = z.enum([
  'SUBMITTED',
  'AWAITING_SUPPLIER_QUOTE',
  'QUEUED_FOR_NEGOTIATION',
  'NEGOTIATING',
  'AWAITING_HUMAN_REVIEW',
  'AGREED',
  'WALKED_AWAY',
  'RENEGOTIATING',
  'CLOSED',
]);

export const createRequisition = z.object({
  buyer_org_id: requiredText,
  supplier_org_id: requiredText,
  buyer_mandate: requiredText,
  buyer_opening_ask: text.optional(),
  buyer_name: text.default('Buyer'),
  supplier_name: text.default('Supplier'),
  max_rounds: z.number().int().min(1).max(10).default(6),
  part_number: text.optional(),
  item_specification: text.optional(),
  buyer_signatory: text.optional(),
  agreement_start_date: z.iso.date().refine((value) => !value.startsWith('0000-'), 'Year must be positive.').optional(),
  unit_weight_lb: z.number().optional(),
  callback_url: text.refine(isAllowedCallbackUrl, 'Must be a public HTTPS callback URL.').optional(),
});

export const listRequisitions = z.object({ party_org_id: requiredText, status: status.optional() });

export const supplierQuote = z.object({
  supplier_mandate: requiredText,
  supplier_opening_quote: requiredText,
  supplier_signatory: text.optional(),
});

export const decision = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('approve'), comment: text.optional(), updated_mandate: text.optional() }),
  z.object({ decision: z.literal('renegotiate'), comment: text.optional(), updated_mandate: requiredText }),
]);

export function parse(schema, value) {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const field = issue.path.join('.');
  throw new HttpError(400, 'bad_request', field ? `${field}: ${issue.message}` : issue.message);
}
