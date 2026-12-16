import { useCallback, useEffect, useState } from 'react';
import { supabase } from '@/db/supabase';
import { DeveloperBalance } from '@/types/types';

/** Per-currency balances from developer_balances (GHS first). Never summed across currencies. */
export function useDeveloperBalances(developerId: string | undefined) {
  const [balances, setBalances] = useState<DeveloperBalance[]>([]);
  const [loading, setLoading] = useState(true);

  const refreshBalances = useCallback(async () => {
    if (!developerId) { setBalances([]); setLoading(false); return; }
    const { data, error } = await supabase
      .from('developer_balances')
      .select('*')
      .eq('developer_id', developerId);
    if (!error && data) {
      const rows = (data as DeveloperBalance[]).slice().sort((a, b) =>
        a.currency === 'GHS' ? -1 : b.currency === 'GHS' ? 1 : a.currency.localeCompare(b.currency));
      setBalances(rows);
    }
    setLoading(false);
  }, [developerId]);

  useEffect(() => { refreshBalances(); }, [refreshBalances]);
  return { balances, loading, refreshBalances };
}

export function balanceFor(balances: DeveloperBalance[], currency: string): DeveloperBalance {
  return balances.find((b) => b.currency === currency)
    || { developer_id: '', currency, available: 0, reserved: 0, total_earned: 0 };
}
