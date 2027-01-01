import React, { useEffect, useState } from 'react';
import { supabase } from '@/db/supabase';
import { Client, Milestone, Project } from '@/types/types';
import { formatCurrency, formatDate } from '@/utils/paystack';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Loader2, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';

const STATUS_STYLES: Record<string, string> = {
  PENDING_FUNDING: 'bg-amber-500/20 text-amber-400 border-amber-500/30',
  FUNDED: 'bg-blue-500/20 text-blue-400 border-blue-500/30',
  DELIVERED: 'bg-violet-500/20 text-violet-400 border-violet-500/30',
  APPROVED: 'bg-emerald-500/20 text-emerald-400 border-emerald-500/30',
  RELEASED: 'bg-emerald-500/20 text-emerald-400 border-emerald-500/30',
  DISPUTED: 'bg-rose-500/20 text-rose-500 border-rose-500/30',
  REFUNDED: 'bg-muted text-muted-foreground',
  CANCELLED: 'bg-muted text-muted-foreground',
};

export function MilestoneStatusBadge({ status }: { status: string }) {
  return (
    <Badge variant="outline" className={`text-[10px] uppercase font-bold ${STATUS_STYLES[status] || ''}`}>
      {status.replace(/_/g, ' ')}
    </Badge>
  );
}

export default function MilestonesPanel({ project, clients }: { project: Project; clients: Client[] }) {
  const [milestones, setMilestones] = useState<Milestone[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [amount, setAmount] = useState('');
  const [description, setDescription] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [clientId, setClientId] = useState('');
  const [creating, setCreating] = useState(false);

  const load = async () => {
    const { data, error } = await supabase
      .from('milestones')
      .select('*')
      .eq('project_id', project.id)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true });
    if (error) toast.error('Could not load milestones: ' + error.message);
    else setMilestones((data as Milestone[]) || []);
    setLoading(false);
  };

  useEffect(() => { load(); }, [project.id]);
  useEffect(() => { if (!clientId && clients.length > 0) setClientId(clients[0].id); }, [clients]);

  const createMilestone = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!clientId) { toast.error('Add a client to this project first'); return; }
    if (!title.trim() || !(parseFloat(amount) > 0)) { toast.error('Enter a title and an amount above zero'); return; }
    setCreating(true);
    try {
      const { error } = await supabase.from('milestones').insert({
        project_id: project.id,
        client_id: clientId,
        title: title.trim(),
        description: description.trim() || null,
        amount: parseFloat(amount),
        currency: project.currency,
        status: 'PENDING_FUNDING',
        sort_order: milestones.length,
        due_date: dueDate || null,
      });
      if (error) throw error;
      setTitle(''); setAmount(''); setDescription(''); setDueDate('');
      toast.success('Milestone created — the client can now fund it from their payment link.');
      await load();
    } catch (err: any) {
      toast.error('Could not create milestone: ' + err.message);
    } finally { setCreating(false); }
  };

  const deleteMilestone = async (m: Milestone) => {
    if (m.status !== 'PENDING_FUNDING') return;
    setBusyId(m.id);
    try {
      const { error } = await supabase.from('milestones').delete().eq('id', m.id);
      if (error) throw error;
      toast.success('Milestone deleted');
      await load();
    } catch (err: any) {
      toast.error('Could not delete milestone: ' + err.message);
    } finally { setBusyId(null); }
  };

  const markDelivered = async (m: Milestone) => {
    setBusyId(m.id);
    try {
      const { data, error } = await supabase.rpc('deliver_milestone', { p_milestone_id: m.id });
      if (error) throw error;
      if (data && data.success === false) throw new Error(data.error || 'Could not mark delivered');
      toast.success('Marked delivered — the client can now approve and release the funds.');
      await load();
    } catch (err: any) {
      toast.error('Could not mark delivered: ' + err.message);
    } finally { setBusyId(null); }
  };

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-lg">Milestone hold (in testing)</CardTitle>
        <CardDescription>
          Clients fund each milestone up front. Funds are held in Wewopay's Paystack balance
          until the client approves your delivery, then credited to your available balance
          (minus the actual Paystack fee and your platform commission) for withdrawal to your bank.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {loading ? (
          <p className="text-sm text-muted-foreground">Loading milestones…</p>
        ) : milestones.length === 0 ? (
          <p className="text-sm text-muted-foreground">No milestones yet. Create the first one below.</p>
        ) : (
          <div className="space-y-3">
            {milestones.map((m) => (
              <div key={m.id} className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3 rounded-xl border border-border/40 bg-muted/20">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-semibold text-sm">{m.title}</span>
                    <MilestoneStatusBadge status={m.status} />
                  </div>
                  {m.description && <p className="text-xs text-muted-foreground mt-0.5">{m.description}</p>}
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {clients.find((c) => c.id === m.client_id)?.name || 'Client'}
                    {m.due_date ? ` · due ${formatDate(m.due_date)}` : ''}
                  </p>
                  {m.status === 'DISPUTED' && m.dispute_reason && (
                    <p className="text-xs text-rose-400 mt-1">Dispute: {m.dispute_reason}</p>
                  )}
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <span className="font-mono font-bold text-sm">{formatCurrency(m.amount, m.currency)}</span>
                  {m.status === 'FUNDED' && (
                    <Button size="sm" disabled={busyId === m.id} onClick={() => markDelivered(m)}>
                      {busyId === m.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : 'Mark delivered'}
                    </Button>
                  )}
                  {m.status === 'PENDING_FUNDING' && (
                    <Button size="sm" variant="ghost" aria-label={`Delete milestone ${m.title}`}
                      disabled={busyId === m.id} onClick={() => deleteMilestone(m)}>
                      <Trash2 className="w-3.5 h-3.5 text-rose-500" />
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        <form onSubmit={createMilestone} className="pt-4 border-t border-border/40 space-y-3">
          <p className="text-sm font-semibold">Add milestone</p>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="ms-title">Title</Label>
              <Input id="ms-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Design mockups" required />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ms-amount">Amount ({project.currency})</Label>
              <Input id="ms-amount" type="number" step="0.01" min="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} required />
            </div>
            <div className="space-y-1.5">
              <Label>Client</Label>
              <Select value={clientId} onValueChange={setClientId}>
                <SelectTrigger><SelectValue placeholder={clients.length ? 'Select client' : 'No clients yet'} /></SelectTrigger>
                <SelectContent>
                  {clients.map((c) => <SelectItem key={c.id} value={c.id}>{c.name} ({c.email})</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ms-due">Due date (optional)</Label>
              <Input id="ms-due" type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ms-desc">Description (optional)</Label>
            <Textarea id="ms-desc" value={description} onChange={(e) => setDescription(e.target.value)} rows={2} />
          </div>
          <Button type="submit" size="sm" disabled={creating || clients.length === 0}>
            {creating ? <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" /> : <Plus className="w-3.5 h-3.5 mr-1.5" />}
            Create milestone
          </Button>
          {clients.length === 0 && (
            <p className="text-xs text-muted-foreground">Add a client to this project before creating milestones.</p>
          )}
        </form>
      </CardContent>
    </Card>
  );
}
