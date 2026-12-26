import { and, isNotNull, sql, type SQL } from "drizzle-orm";
import { schema, type Tx } from "@tickzy/db";

/**
 * Forgets the stored answers of AI runs that read one of these messages (ADR-060): an answer is written from the
 * customer's words, so it goes when they are deleted or erased. The log row (cost, model, outcome) stays.
 * `messageIds` is a query that returns message ids.
 */
export async function forgetAiAnswers(tx: Tx, messageIds: SQL): Promise<number> {
  const rows = await tx.update(schema.aiActions).set({ result: null })
    .where(and(isNotNull(schema.aiActions.result), sql`${schema.aiActions.inputRefs} && ARRAY(${messageIds})`)).returning({ id: schema.aiActions.id });
  return rows.length;
}
