import { supabase } from '@/db/supabase';
import { Developer } from '@/types/types';
import { formatCurrency } from '@/utils/paystack';

export interface PayoutResult {
  success: boolean;
  status: 'SUCCESS' | 'PROCESSING';
  message: string;
  amount?: number;
  currency?: string;
  transferCode?: string;
}

/** Extract the server's error message from a Supabase Edge Function error. */
export async function extractFunctionError(error: any): Promise<string> {
  try {
    if (error?.context && typeof error.context.json === 'function') {
      const body = await error.context.clone().json();
      if (body?.error || body?.message) return body.error || body.message;
    }
  } catch { /* fall through */ }
  return error?.message || 'Request failed. Please try again.';
}

/**
 * Cash out the developer's available balance in one currency.
 * The disburse-payout Edge Function is the only path: it reserves the
 * balance server-side and calls the Paystack Transfer API. There is no
 * client-side fallback — if the function fails, nothing is paid and the
 * server error is surfaced as-is.
 */
export async function executeCashOut(
  developer: Developer,
  currency: string = 'GHS',
  availableBalance?: number,
): Promise<PayoutResult> {
  if (!developer) throw new Error('Developer profile not loaded');
  if (!developer.bank_verified) {
    throw new Error('Please verify your bank or mobile money account in Settings first.');
  }
  if (availableBalance !== undefined && Number(availableBalance) <= 0) {
    throw new Error(`No available ${currency} balance to withdraw.`);
  }

  const { data, error } = await supabase.functions.invoke('disburse-payout', {
    body: {
      developerId: developer.id,
      currency,
      idempotency_key: crypto.randomUUID(),
    },
  });

  if (error) throw new Error(await extractFunctionError(error));
  if (!data?.success) throw new Error(data?.error || data?.message || 'Withdrawal could not be completed.');

  const amount = Number(data.amount ?? availableBalance ?? 0);
  const curr = data.currency || currency;
  const status: 'SUCCESS' | 'PROCESSING' = data.status === 'SUCCESS' ? 'SUCCESS' : 'PROCESSING';
  return {
    success: true,
    status,
    amount,
    currency: curr,
    transferCode: data.transferCode,
    message:
      status === 'SUCCESS'
        ? `Cash out complete: ${formatCurrency(amount, curr)} sent to ${developer.bank_name || 'your bank'}.`
        : `${formatCurrency(amount, curr)} withdrawal reserved and awaiting Paystack confirmation — it has not reached your bank yet.`,
  };
}
