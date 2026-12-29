import { createHmac, timingSafeEqual } from 'node:crypto';
import type { EscrowRecord } from '../db/store.js';

export interface GeneratedPaymentLink {
  paymentReference: string;
  paymentUrl: string;
  mode: 'paystack' | 'mock';
}

export interface PaystackWebhookEvent {
  event: string;
  reference: string;
  status: string;
  amount: number;
  escrowId: string | null;
}

export async function generatePaymentLink(params: {
  escrow: EscrowRecord;
  buyerEmail?: string | null;
  paystackSecretKey?: string;
  publicBaseUrl: string;
}): Promise<GeneratedPaymentLink> {
  const cleanBase = params.publicBaseUrl.replace(/\/$/, '');
  const paymentReference = `tb_${params.escrow.id.replace(/-/g, '').slice(0, 12)}_${Date.now()}`;
  const mockUrl = `${cleanBase}/pay/${params.escrow.id}`;

  const secretKey = params.paystackSecretKey?.trim() ?? '';
  if (!secretKey) {
    return {
      paymentReference,
      paymentUrl: mockUrl,
      mode: 'mock',
    };
  }

  const email =
    params.buyerEmail?.trim() ||
    `buyer+${params.escrow.id.slice(0, 8)}@trustbot.demo`;

  try {
    const response = await fetch(
      'https://api.paystack.co/transaction/initialize',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secretKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          email,
          amount: params.escrow.amountKobo,
          currency: params.escrow.currency,
          reference: paymentReference,
          callback_url: `${mockUrl}?callback=paystack`,
          metadata: {
            escrow_id: params.escrow.id,
            chat_id: params.escrow.chatId,
          },
        }),
      },
    );

    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      console.warn(
        `[paystack] Initialize failed (${response.status}): ${bodyText}. Falling back to mock checkout.`,
      );
      return {
        paymentReference,
        paymentUrl: mockUrl,
        mode: 'mock',
      };
    }

    const json = (await response.json()) as {
      status?: boolean;
      data?: { authorization_url?: string; reference?: string };
    };

    if (json.status && json.data?.authorization_url) {
      return {
        paymentReference: json.data.reference ?? paymentReference,
        paymentUrl: json.data.authorization_url,
        mode: 'paystack',
      };
    }

    console.warn(
      '[paystack] Unexpected response payload; falling back to mock checkout.',
    );
    return {
      paymentReference,
      paymentUrl: mockUrl,
      mode: 'mock',
    };
  } catch (err) {
    console.warn(
      '[paystack] Network error calling Paystack API; falling back to mock checkout:',
      err,
    );
    return {
      paymentReference,
      paymentUrl: mockUrl,
      mode: 'mock',
    };
  }
}

/**
 * Verifies Paystack's HMAC-SHA512 webhook signature against the raw request body.
 */
export function verifyPaystackSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secretKey: string,
): boolean {
  if (!signatureHeader || !secretKey.trim()) {
    return false;
  }

  const expectedHex = createHmac('sha512', secretKey)
    .update(rawBody, 'utf8')
    .digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'utf8');
  const receivedBuf = Buffer.from(signatureHeader.trim(), 'utf8');

  if (expectedBuf.length !== receivedBuf.length) {
    return false;
  }

  return timingSafeEqual(expectedBuf, receivedBuf);
}

export function parsePaystackWebhookPayload(
  rawBody: string,
): PaystackWebhookEvent | null {
  try {
    const parsed = JSON.parse(rawBody) as {
      event?: string;
      data?: {
        reference?: string;
        status?: string;
        amount?: number;
        metadata?: { escrow_id?: string };
      };
    };

    if (!parsed.event || !parsed.data?.reference) {
      return null;
    }

    return {
      event: parsed.event,
      reference: parsed.data.reference,
      status: parsed.data.status ?? '',
      amount: Number(parsed.data.amount ?? 0),
      escrowId: parsed.data.metadata?.escrow_id ?? null,
    };
  } catch {
    return null;
  }
}
