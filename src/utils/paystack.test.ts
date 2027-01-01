import { describe, it, expect } from 'vitest';
import { calculatePaystackFee, calculatePaymentSplits, formatCurrency } from './paystack';

describe('Paystack fee calculation', () => {
  it('calculates Ghana (GHS) fee at 1.95%', () => {
    // 500 GHS * 1.95% = 9.75 GHS
    const fee = calculatePaystackFee(500, 'GHS');
    expect(fee).toBe(9.75);
  });

  it('calculates USD fee with 2.9% + 0.30 fixed fee', () => {
    // 100 USD * 2.9% + 0.30 = 3.20 USD
    const fee = calculatePaystackFee(100, 'USD');
    expect(fee).toBe(3.2);
  });

  it('calculates payment splits accurately', () => {
    // 500 GHS with 3.0% commission:
    // Paystack fee (1.95%) = 9.75
    // Platform fee (3.0%) = 15.00
    // Net to dev = 500 - 9.75 - 15.00 = 475.25
    const splits = calculatePaymentSplits(500, 3.0, 'GHS');
    expect(splits.grossAmount).toBe(500);
    expect(splits.paystackFee).toBe(9.75);
    expect(splits.platformFee).toBe(15);
    expect(splits.developerAmount).toBe(475.25);
  });

  it('formats currency with symbol and 2 decimal points', () => {
    expect(formatCurrency(500, 'GHS')).toBe('GH₵ 500.00');
    expect(formatCurrency(120.5, 'USD')).toBe('$ 120.50');
  });
});
