export interface InvoiceData {
  orderId: string;
  customerId: string;
  subtotalCents: number;
  taxRate: number;
}

export interface RenderedInvoice {
  invoiceNumber: string;
  totalCents: number;
  renderedAt: string;
  pdfBytes: Uint8Array;
}

/**
 * Shared business logic reused by both Next.js server routes and background tasks.
 */
export async function renderInvoice(
  data: InvoiceData,
  options?: { signal?: AbortSignal }
): Promise<RenderedInvoice> {
  if (options?.signal?.aborted) {
    throw new Error("Invoice rendering aborted");
  }
  const taxCents = Math.round(data.subtotalCents * data.taxRate);
  const totalCents = data.subtotalCents + taxCents;
  const text = `INVOICE #INV-${data.orderId}\nCustomer: ${data.customerId}\nTotal: ${(totalCents / 100).toFixed(2)}\n`;
  return {
    invoiceNumber: `INV-${data.orderId}`,
    totalCents,
    renderedAt: new Date().toISOString(),
    pdfBytes: new TextEncoder().encode(text),
  };
}
