import React, { useEffect, useState } from 'react';
import AdminLayout from '@/components/layouts/AdminLayout';
import { supabase } from '@/db/supabase';
import { Developer, DeveloperBalance, Milestone } from '@/types/types';
import { formatCurrency } from '@/utils/paystack';
import { extractFunctionError } from '@/utils/payoutService';
import { MilestoneStatusBadge } from '@/components/dashboard/MilestonesPanel';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';

interface QueueRow extends DeveloperBalance {
  developer?: Developer;
}
interface DisputedRow extends Milestone {
  project?: { name: string; currency: string };
  client?: { name: string; email: string };
}

export default function AdminPayoutsQueuePage() {
  const [rows, setRows] = useState<QueueRow[]>([]);
  const [disputed, setDisputed] = useState<DisputedRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [processingKey, setProcessingKey] = useState<string | null>(null);
  const [batchProcessing, setBatchProcessing] = useState(false);

  const loadQueue = async () => {
    try {
      setLoading(true);
      const [balRes, dispRes] = await Promise.all([
        supabase
          .from('developer_balances')
          .select('*, developer:developers(*)')
          .gt('available', 0)
          .order('available', { ascending: false }),
        supabase
          .from('milestones')
          .select('*, project:projects(name, currency), client:clients(name, email)')
          .eq('status', 'DISPUTED')
          .order('created_at', { ascending: true }),
      ]);
      if (balRes.error) throw balRes.error;
      setRows((balRes.data as QueueRow[]) || []);
      if (!dispRes.error) setDisputed((dispRes.data as DisputedRow[]) || []);
    } catch (err: any) {
      toast.error('Could not load payout queue: ' + err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { loadQueue(); }, []);

  // Edge Function only — no RPC/direct-insert fallbacks. A failure pays nothing.
  const handleExecutePayout = async (row: QueueRow): Promise<boolean> => {
    const dev = row.developer;
    if (!dev) return false;
    if (!dev.bank_verified) {
      toast.error(`${dev.name}'s bank account is not verified yet!`);
      return false;
    }
    const key = `${row.developer_id}-${row.currency}`;
    try {
      setProcessingKey(key);
      const { data, error } = await supabase.functions.invoke('disburse-payout', {
        body: { developerId: row.developer_id, currency: row.currency, idempotency_key: crypto.randomUUID() },
      });
      if (error) throw new Error(await extractFunctionError(error));
      if (!data?.success) throw new Error(data?.error || 'Payout failed');
      toast.success(
        data.status === 'SUCCESS'
          ? `Paid ${formatCurrency(data.amount ?? row.available, data.currency || row.currency)} to ${dev.name} (${dev.bank_name}).`
          : `${formatCurrency(data.amount ?? row.available, data.currency || row.currency)} for ${dev.name} reserved, awaiting Paystack confirmation — not yet in their bank.`
      );
      return true;
    } catch (err: any) {
      toast.error('Payout failed: ' + err.message);
      return false;
    } finally {
      setProcessingKey(null);
    }
  };

  const handlePayAllVerified = async () => {
    const verified = rows.filter((r) => r.developer?.bank_verified);
    if (verified.length === 0) { toast.error('No verified developers with an available balance.'); return; }
    setBatchProcessing(true);
    let paid = 0;
    for (const row of verified) {
      if (await handleExecutePayout(row)) paid += 1;
    }
    setBatchProcessing(false);
    toast.info(`Batch complete: ${paid}/${verified.length} payouts submitted.`);
    await loadQueue();
  };

  const resolveDispute = async (m: DisputedRow, outcome: 'RELEASE' | 'REFUND') => {
    setProcessingKey(`dispute-${m.id}`);
    try {
      if (outcome === 'RELEASE') {
        const { data, error } = await supabase.rpc('admin_resolve_dispute', {
          p_milestone_id: m.id,
          p_outcome: 'RELEASE',
        });
        if (error) throw error;
        if (data && data.success === false) throw new Error(data.error || 'Resolution was not confirmed');
        toast.success(`Dispute resolved: ${formatCurrency(m.amount, m.currency)} released to the developer's available balance.`);
      } else {
        const { data, error } = await supabase.functions.invoke('refund-milestone', {
          body: { milestone_id: m.id },
        });
        if (error) throw new Error(await extractFunctionError(error));
        if (!data?.success) throw new Error(data?.error || 'Refund failed');
        toast.success(`Milestone refunded to the client (${formatCurrency(m.amount, m.currency)}).`);
      }
      await loadQueue();
    } catch (err: any) {
      toast.error('Could not resolve dispute: ' + err.message);
    } finally {
      setProcessingKey(null);
    }
  };

  const owedByCurrency = rows.reduce<Record<string, number>>((acc, r) => {
    acc[r.currency] = (acc[r.currency] || 0) + Number(r.available || 0);
    return acc;
  }, {});

  return (
    <AdminLayout>
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold tracking-tight">Pending Payout Queue</h1>
            <p className="text-sm text-muted-foreground">
              Available developer balances per currency, disbursed via the disburse-payout function (Paystack Transfer).
            </p>
          </div>
          <Button
            className="bg-emerald-600 hover:bg-emerald-700 text-white font-bold"
            disabled={batchProcessing || rows.length === 0}
            onClick={handlePayAllVerified}
          >
            {batchProcessing ? (
              <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Dispatching Transfers...</>
            ) : (
              'Pay All Verified Developers'
            )}
          </Button>
        </div>

        <div className="p-4 rounded-xl bg-card border border-border/60 flex items-center justify-between">
          <div>
            <span className="text-xs text-muted-foreground block">Total Available in Queue (per currency)</span>
            <span className="text-2xl font-bold font-mono text-emerald-400">
              {Object.keys(owedByCurrency).length === 0
                ? formatCurrency(0, 'GHS')
                : Object.entries(owedByCurrency).map(([c, v]) => formatCurrency(v, c)).join(' · ')}
            </span>
          </div>
          <span className="text-xs text-muted-foreground">
            {rows.length} balance{rows.length === 1 ? '' : 's'} awaiting settlement
          </span>
        </div>

        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-lg">Developers Awaiting Transfer</CardTitle>
            <CardDescription>
              One row per developer and currency. PROCESSING means the balance is reserved and
              Paystack confirmation is still pending — it is not yet in the developer's bank.
            </CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            <div className="w-full max-w-full overflow-x-auto bg-card">
              <table className="w-full text-left text-sm [&>div]:max-w-full">
                <thead className="border-b border-border/60 bg-muted/30 text-xs text-muted-foreground">
                  <tr>
                    <th className="py-3 px-4 font-medium whitespace-nowrap">Developer</th>
                    <th className="py-3 px-4 font-medium whitespace-nowrap">Available Balance</th>
                    <th className="py-3 px-4 font-medium whitespace-nowrap">Reserved</th>
                    <th className="py-3 px-4 font-medium whitespace-nowrap">Bank & Account</th>
                    <th className="py-3 px-4 font-medium whitespace-nowrap">Status</th>
                    <th className="py-3 px-4 font-medium whitespace-nowrap text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/40 text-xs">
                  {loading ? (
                    <tr><td colSpan={6} className="py-10 text-center text-muted-foreground">Loading queue…</td></tr>
                  ) : rows.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-10 text-center text-muted-foreground">
                        No pending payouts in queue! All developer balances are settled.
                      </td>
                    </tr>
                  ) : (
                    rows.map((row) => {
                      const dev = row.developer;
                      const key = `${row.developer_id}-${row.currency}`;
                      return (
                        <tr key={key} className="hover:bg-muted/20">
                          <td className="py-3 px-4 whitespace-nowrap">
                            <p className="font-semibold text-foreground">{dev?.name || row.developer_id}</p>
                            <p className="text-muted-foreground text-[11px]">{dev?.email}</p>
                          </td>
                          <td className="py-3 px-4 font-mono font-bold text-emerald-400 whitespace-nowrap">
                            {formatCurrency(row.available, row.currency)}
                          </td>
                          <td className="py-3 px-4 font-mono text-muted-foreground whitespace-nowrap">
                            {formatCurrency(row.reserved, row.currency)}
                          </td>
                          <td className="py-3 px-4 whitespace-nowrap">
                            <p className="font-medium text-foreground">{dev?.bank_name || 'No bank'}</p>
                            <p className="text-muted-foreground text-[11px]">
                              {dev?.bank_account_number ? `••••${dev.bank_account_number.slice(-4)}` : '—'}
                            </p>
                          </td>
                          <td className="py-3 px-4 whitespace-nowrap">
                            {dev?.bank_verified ? (
                              <Badge className="bg-emerald-500/20 text-emerald-400 text-[10px]">Verified</Badge>
                            ) : (
                              <Badge variant="destructive" className="text-[10px]">Unverified</Badge>
                            )}
                          </td>
                          <td className="py-3 px-4 text-right whitespace-nowrap">
                            <Button
                              size="sm"
                              className="bg-emerald-600 hover:bg-emerald-700 text-white font-semibold h-8 text-xs"
                              disabled={!dev?.bank_verified || processingKey === key}
                              onClick={async () => { if (await handleExecutePayout(row)) await loadQueue(); }}
                            >
                              {processingKey === key ? 'Transferring...' : `Pay Out ${row.currency}`}
                            </Button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-lg">Disputed Milestones</CardTitle>
            <CardDescription>
              Held milestone funds under dispute. Release credits the developer's available
              balance; Refund returns the money to the client via Paystack.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {disputed.length === 0 ? (
              <p className="text-sm text-muted-foreground">No disputed milestones.</p>
            ) : (
              disputed.map((m) => (
                <div key={m.id} className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3 rounded-xl border border-border/40 bg-muted/20">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-semibold text-sm">{m.title}</span>
                      <MilestoneStatusBadge status={m.status} />
                    </div>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      {m.project?.name || 'Project'} · {m.client?.name || 'Client'} ({m.client?.email || ''})
                    </p>
                    {m.dispute_reason && <p className="text-xs text-rose-400 mt-1">Dispute: {m.dispute_reason}</p>}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="font-mono font-bold text-sm">{formatCurrency(m.amount, m.currency)}</span>
                    <Button size="sm" disabled={processingKey === `dispute-${m.id}`} onClick={() => resolveDispute(m, 'RELEASE')}>
                      Release to developer
                    </Button>
                    <Button size="sm" variant="outline" disabled={processingKey === `dispute-${m.id}`} onClick={() => resolveDispute(m, 'REFUND')}>
                      Refund client
                    </Button>
                  </div>
                </div>
              ))
            )}
          </CardContent>
        </Card>
      </div>
    </AdminLayout>
  );
}
