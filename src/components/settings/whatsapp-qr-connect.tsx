'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { CheckCircle2, Loader2, QrCode, RefreshCw, Unplug, XCircle } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { useAuth } from '@/hooks/use-auth';
import { SettingsPanelHead } from './settings-panel-head';
import { WhatsAppConfig } from './whatsapp-config';

interface QueueSettings {
  window_start: number;
  window_end: number;
  daily_cap: number;
  min_interval_seconds: number;
  max_interval_seconds: number;
  next_send_at: string | null;
}

interface StatusResponse {
  server_configured: boolean;
  provider: 'evolution' | 'meta' | null;
  state?: string;
  status?: string;
  owner?: string | null;
  last_error?: string | null;
  queue?: QueueSettings;
}

function formatPhone(digits?: string | null): string {
  if (!digits) return '';
  const d = digits.replace(/\D/g, '');
  if (d.startsWith('55') && d.length >= 12) {
    const ddd = d.slice(2, 4);
    const rest = d.slice(4);
    return `+55 (${ddd}) ${rest.slice(0, rest.length - 4)}-${rest.slice(-4)}`;
  }
  return `+${d}`;
}

/**
 * Painel de WhatsApp nas Configurações. Padrão: conexão por QR code
 * (Evolution API). A API oficial da Meta continua disponível como
 * alternativa, só quando nenhum número por QR estiver configurado.
 */
export function WhatsAppSettings() {
  const { canEditSettings } = useAuth();
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [qr, setQr] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [showMeta, setShowMeta] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/whatsapp/evolution/connect', { cache: 'no-store' });
      const data = (await res.json()) as StatusResponse;
      if (res.ok) setStatus(data);
      return data;
    } catch {
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [load]);

  const stopPolling = () => {
    if (pollRef.current) clearInterval(pollRef.current);
    pollRef.current = null;
  };

  const connect = async () => {
    setConnecting(true);
    try {
      const res = await fetch('/api/whatsapp/evolution/connect', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Falha ao gerar o QR code');
      if (data.connected) {
        toast.success('WhatsApp já está conectado.');
        setQr(null);
        await load();
        return;
      }
      setQr(data.qr ?? null);
      // Confere a cada 3 s se o QR foi lido; renova o QR a cada 40 s.
      stopPolling();
      let ticks = 0;
      pollRef.current = setInterval(async () => {
        ticks++;
        const s = await load();
        if (s?.status === 'connected') {
          stopPolling();
          setQr(null);
          toast.success('WhatsApp conectado!');
          return;
        }
        if (ticks % 13 === 0) {
          const r = await fetch('/api/whatsapp/evolution/connect', { method: 'POST' });
          const d = await r.json().catch(() => ({}));
          if (d.qr) setQr(d.qr);
        }
        if (ticks > 100) {
          stopPolling();
          setQr(null);
        }
      }, 3000);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Falha ao conectar');
    } finally {
      setConnecting(false);
    }
  };

  const disconnect = async () => {
    if (!window.confirm('Desconectar este número do CRM? Os disparos em andamento ficam pausados até reconectar.')) return;
    setDisconnecting(true);
    try {
      const res = await fetch('/api/whatsapp/evolution/connect', { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Falha ao desconectar');
      toast.success('WhatsApp desconectado.');
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Falha ao desconectar');
    } finally {
      setDisconnecting(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" /> Carregando…
      </div>
    );
  }

  // Conta já na API oficial: mostra o painel antigo.
  if (status?.provider === 'meta') return <WhatsAppConfig />;

  const connected = status?.status === 'connected';

  return (
    <div className="space-y-6">
      <SettingsPanelHead
        title="WhatsApp"
        description="Conecte o número do WhatsApp lendo um QR code, como no WhatsApp Web. Mensagens, fluxos, IA e disparos passam por ele."
      />

      {!status?.server_configured && (
        <Alert variant="destructive">
          <XCircle className="size-4" />
          <AlertTitle>Servidor do WhatsApp não configurado</AlertTitle>
          <AlertDescription>
            Faltam as variáveis EVOLUTION_API_URL e EVOLUTION_API_KEY no servidor do CRM.
          </AlertDescription>
        </Alert>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            {connected ? (
              <CheckCircle2 className="size-5 text-emerald-500" />
            ) : (
              <QrCode className="size-5 text-muted-foreground" />
            )}
            {connected ? 'Conectado' : 'Conectar por QR code'}
          </CardTitle>
          <CardDescription>
            {connected
              ? `Número conectado: ${formatPhone(status?.owner) || 'conectado'}`
              : 'No celular do chip: WhatsApp → Aparelhos conectados → Conectar um aparelho, e aponte para o QR code.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {status?.state === 'unreachable' && (
            <Alert variant="destructive">
              <AlertTitle>Servidor do WhatsApp fora do ar</AlertTitle>
              <AlertDescription>O CRM não conseguiu falar com o servidor do WhatsApp agora.</AlertDescription>
            </Alert>
          )}
          {!connected && status?.last_error && (
            <p className="text-sm text-muted-foreground">Último aviso: {status.last_error}</p>
          )}

          {qr && !connected && (
            <div className="flex flex-col items-center gap-3">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={qr} alt="QR code do WhatsApp" className="size-64 rounded-md border bg-white p-2" />
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="size-4 animate-spin" /> Aguardando a leitura…
              </p>
            </div>
          )}

          {canEditSettings && (
            <div className="flex flex-wrap gap-2">
              {!connected && (
                <Button onClick={connect} disabled={connecting || !status?.server_configured}>
                  {connecting ? <Loader2 className="size-4 animate-spin" /> : <QrCode className="size-4" />}
                  {qr ? 'Gerar novo QR code' : 'Gerar QR code'}
                </Button>
              )}
              <Button variant="outline" onClick={() => void load()}>
                <RefreshCw className="size-4" /> Atualizar status
              </Button>
              {connected && (
                <Button variant="destructive" onClick={disconnect} disabled={disconnecting}>
                  {disconnecting ? <Loader2 className="size-4 animate-spin" /> : <Unplug className="size-4" />}
                  Desconectar
                </Button>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {status?.provider === 'evolution' && status.queue && (
        <QueueSettingsCard initial={status.queue} canEdit={canEditSettings} onSaved={load} />
      )}

      {status?.provider === null && canEditSettings && (
        <div className="space-y-4">
          <Button variant="ghost" size="sm" onClick={() => setShowMeta((v) => !v)}>
            {showMeta ? 'Esconder' : 'Usar a API oficial da Meta em vez do QR code (avançado)'}
          </Button>
          {showMeta && <WhatsAppConfig />}
        </div>
      )}
    </div>
  );
}

function QueueSettingsCard({
  initial,
  canEdit,
  onSaved,
}: {
  initial: QueueSettings;
  canEdit: boolean;
  onSaved: () => Promise<unknown>;
}) {
  const [form, setForm] = useState({
    window_start: initial.window_start,
    window_end: initial.window_end,
    daily_cap: initial.daily_cap,
    min_interval_seconds: initial.min_interval_seconds,
    max_interval_seconds: initial.max_interval_seconds,
  });
  const [saving, setSaving] = useState(false);

  const field = (key: keyof typeof form, label: string, hint: string) => (
    <div className="space-y-1.5">
      <Label htmlFor={`q-${key}`}>{label}</Label>
      <Input
        id={`q-${key}`}
        type="number"
        value={form[key]}
        disabled={!canEdit}
        onChange={(e) => setForm((f) => ({ ...f, [key]: Number(e.target.value) }))}
      />
      <p className="text-xs text-muted-foreground">{hint}</p>
    </div>
  );

  const save = async () => {
    setSaving(true);
    try {
      const res = await fetch('/api/whatsapp/evolution/connect', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Falha ao salvar');
      toast.success('Limites de disparo salvos.');
      await onSaved();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Falha ao salvar');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Proteção contra banimento</CardTitle>
        <CardDescription>
          Os disparos saem um por vez, com intervalo aleatório, só no horário definido e até o limite do dia (horário
          de Brasília). Chip novo: comece com 20 a 40 por dia e aumente aos poucos.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          {field('window_start', 'Começa às (hora)', 'Ex.: 8 = 8h')}
          {field('window_end', 'Para às (hora)', 'Ex.: 20 = 20h')}
          {field('daily_cap', 'Limite por dia', 'Máximo de mensagens de disparo por dia')}
          <div />
          {field('min_interval_seconds', 'Intervalo mínimo (segundos)', 'Espera mínima entre dois envios')}
          {field('max_interval_seconds', 'Intervalo máximo (segundos)', 'Espera máxima entre dois envios')}
        </div>
        {initial.next_send_at && (
          <p className="text-xs text-muted-foreground">
            Próximo envio liberado a partir de {new Date(initial.next_send_at).toLocaleString('pt-BR')}.
          </p>
        )}
        {canEdit && (
          <Button onClick={save} disabled={saving}>
            {saving && <Loader2 className="size-4 animate-spin" />} Salvar limites
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
