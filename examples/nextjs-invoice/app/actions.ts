import { runs, tasks } from "@flaretask/sdk";
import type { generateInvoice } from "@/workers/invoice";

/**
 * Example Next.js Server Action showing ZERO-runtime-import type-safe triggering:
 * `import type` guarantees worker modules are never bundled into the Next.js server/client build.
 */
export async function triggerInvoiceAction(orderId: string, customerId: string) {
  const handle = await tasks.trigger<typeof generateInvoice>(
    "invoice.generate",
    {
      orderId,
      customerId,
      subtotalCents: 4200,
      taxRate: 0.08,
    },
    {
      idempotencyKey: `invoice:${orderId}`,
      idempotencyKeyTTL: "24h",
      concurrencyKey: `customer:${customerId}`,
      tags: ["billing", `customer:${customerId}`],
    }
  );

  return { runId: handle.id, status: handle.status };
}

export async function listScheduledInvoices() {
  const upcoming = [];
  for await (const run of runs.list({ status: ["DELAYED"], tag: "billing", limit: 25 })) {
    upcoming.push({
      id: run.id,
      task: run.taskIdentifier,
      delayedUntil: run.delayedUntil,
    });
  }
  return upcoming;
}
