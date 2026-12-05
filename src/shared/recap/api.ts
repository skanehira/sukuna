import { z } from "zod";
const seq = z.number().int().nonnegative();
export const saveReadSchema = z.strictObject({ readSeq: seq.optional(), position: seq.optional() });
export const recapResponseSchema = z.strictObject({
  questions: z.array(
    z.strictObject({ id: z.string(), seq, kind: z.enum(["choice", "text"]), text: z.string() }),
  ),
  pendingPermission: z
    .strictObject({ requestId: z.string(), seq, toolName: z.string(), summary: z.string() })
    .nullable(),
  draft: z.strictObject({ exists: z.boolean() }),
  counts: z.strictObject({ stock: seq, threads: seq, activeThreads: seq, queue: seq }),
  lastReadSeq: seq,
  lastPosition: seq.nullable(),
});
export type RecapResponse = z.infer<typeof recapResponseSchema>;
