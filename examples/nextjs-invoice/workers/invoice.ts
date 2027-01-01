import { schedules, task } from "@flaretask/sdk";
import { renderInvoice } from "@/lib/invoice";

export const generateInvoice = task({
  id: "invoice.generate",
  runtime: "node22-slim",
  pool: "cloudflare",
  concurrency: {
    key: (input: { customerId: string }) => `customer:${input.customerId}`,
    limit: 1,
  },
  retry: {
    maxAttempts: 3,
    backoff: "exponential",
  },
  timeoutSec: 300,
  async run(
    input: { orderId: string; customerId: string; subtotalCents: number; taxRate: number },
    ctx
  ) {
    ctx.logger.info("Starting invoice generation", { orderId: input.orderId });

    const rendered = await ctx.step.run("render-invoice", async () => {
      const result = await renderInvoice(input, { signal: ctx.signal });
      return {
        invoiceNumber: result.invoiceNumber,
        totalCents: result.totalCents,
        renderedAt: result.renderedAt,
        byteLength: result.pdfBytes.byteLength,
      };
    });

    const artifact = await ctx.artifacts.upload(
      `${rendered.invoiceNumber}.pdf`,
      JSON.stringify(rendered),
      { contentType: "application/pdf" }
    );

    return {
      invoiceNumber: rendered.invoiceNumber,
      totalCents: rendered.totalCents,
      artifactId: artifact.id,
      idempotencyKey: ctx.idempotencyKey,
    };
  },
});

export const dailyInvoiceReconcile = schedules.task({
  id: "invoice.daily-reconcile",
  cron: "0 2 * * *",
  timezone: "Asia/Shanghai",
  retry: {
    maxAttempts: 1, // Example: at-most-once scheduled summary
  },
  async run(input, ctx) {
    ctx.logger.info("Running daily reconciliation", { scheduledAt: input.scheduledAt });
    return { reconciledAt: input.scheduledAt, ok: true };
  },
});
