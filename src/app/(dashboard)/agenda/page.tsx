"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import {
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Loader2,
  MessageSquare,
  Plus,
  Video,
  X,
} from "lucide-react";

import { createClient } from "@/lib/supabase/client";
import { useCan } from "@/hooks/use-can";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

// Tudo na Agenda é mostrado no horário de Brasília (UTC-3 fixo).
const BRT_MS = 3 * 3600 * 1000;
const HOUR_START = 7;
const HOUR_END = 21;
const ROW_PX = 48; // altura de 1 hora na grade
const WEEKDAYS = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"];

interface Appointment {
  id: string;
  title: string;
  starts_at: string;
  duration_minutes: number;
  status: string;
  meet_url: string | null;
  conversation_id: string | null;
  contact_id: string | null;
  created_by: string;
  calendar_error: string | null;
  contact: { name: string | null; phone: string | null; company: string | null } | null;
}

interface ContactOption {
  id: string;
  name: string | null;
  phone: string;
  company: string | null;
}

/** Relógio de Brasília de um instante: { y, m, d, h, min, wd }. */
function brt(date: Date) {
  const l = new Date(date.getTime() - BRT_MS);
  return {
    y: l.getUTCFullYear(),
    m: l.getUTCMonth(),
    d: l.getUTCDate(),
    h: l.getUTCHours(),
    min: l.getUTCMinutes(),
    wd: l.getUTCDay(),
  };
}

/** Segunda-feira 00:00 (Brasília) da semana de `date`, como instante UTC. */
function weekStart(date: Date): Date {
  const t = brt(date);
  const diff = (t.wd + 6) % 7; // dias desde segunda
  return new Date(Date.UTC(t.y, t.m, t.d - diff) + BRT_MS);
}

const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86400000);
const pad = (n: number) => String(n).padStart(2, "0");
const fmtDay = (d: Date) => {
  const t = brt(d);
  return `${pad(t.d)}/${pad(t.m + 1)}`;
};
const fmtTime = (d: Date) => {
  const t = brt(d);
  return `${pad(t.h)}:${pad(t.min)}`;
};
const isoDateBrt = (d: Date) => {
  const t = brt(d);
  return `${t.y}-${pad(t.m + 1)}-${pad(t.d)}`;
};
const contactLabel = (a: Appointment) =>
  a.contact?.name || a.contact?.company || a.contact?.phone || "Lead";

export default function AgendaPage() {
  const canEdit = useCan("send-messages");
  const [anchor, setAnchor] = useState(() => weekStart(new Date()));
  const [items, setItems] = useState<Appointment[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<Appointment | null>(null);
  const [creating, setCreating] = useState<{ date: string; time: string; contactId?: string } | null>(null);

  const days = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(anchor, i)), [anchor]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const from = anchor.toISOString();
      const to = addDays(anchor, 7).toISOString();
      const res = await fetch(`/api/appointments?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, {
        cache: "no-store",
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Falha ao carregar a agenda");
      setItems(data.appointments ?? []);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Falha ao carregar a agenda");
    } finally {
      setLoading(false);
    }
  }, [anchor]);

  useEffect(() => {
    void load();
  }, [load]);

  const todayKey = isoDateBrt(new Date());
  const weekLabel = `${fmtDay(days[0])} a ${fmtDay(days[6])}`;
  const upcoming = items.filter((a) => new Date(a.starts_at).getTime() >= Date.now() - 3600000);

  return (
    <div className="flex h-full flex-col gap-4 p-4 sm:p-6">
      {/* Barra superior */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Button variant="outline" size="icon" onClick={() => setAnchor((a) => addDays(a, -7))} aria-label="Semana anterior">
            <ChevronLeft className="size-4" />
          </Button>
          <Button variant="outline" onClick={() => setAnchor(weekStart(new Date()))}>
            Hoje
          </Button>
          <Button variant="outline" size="icon" onClick={() => setAnchor((a) => addDays(a, 7))} aria-label="Próxima semana">
            <ChevronRight className="size-4" />
          </Button>
          <span className="ml-2 text-sm font-medium text-foreground">Semana de {weekLabel}</span>
          {loading && <Loader2 className="size-4 animate-spin text-muted-foreground" />}
        </div>
        {canEdit && (
          <Button onClick={() => setCreating({ date: isoDateBrt(new Date(Date.now() + 86400000)), time: "10:00" })}>
            <Plus className="size-4" /> Novo agendamento
          </Button>
        )}
      </div>

      {/* Grade da semana (telas médias para cima) */}
      <div className="hidden min-h-0 flex-1 overflow-auto rounded-lg border border-border md:block">
        <div className="grid min-w-[760px]" style={{ gridTemplateColumns: "56px repeat(7, minmax(0, 1fr))" }}>
          <div className="sticky top-0 z-10 border-b border-border bg-background" />
          {days.map((d) => {
            const key = isoDateBrt(d);
            return (
              <div
                key={key}
                className={cn(
                  "sticky top-0 z-10 border-b border-l border-border bg-background px-2 py-2 text-center text-xs",
                  key === todayKey && "text-primary",
                )}
              >
                <div className="font-medium">{WEEKDAYS[brt(d).wd]}</div>
                <div className={cn("text-muted-foreground", key === todayKey && "font-semibold text-primary")}>{fmtDay(d)}</div>
              </div>
            );
          })}

          {/* Coluna das horas */}
          <div className="relative" style={{ height: (HOUR_END - HOUR_START) * ROW_PX }}>
            {Array.from({ length: HOUR_END - HOUR_START }, (_, i) => (
              <div
                key={i}
                className="absolute right-2 -translate-y-2 text-[10px] text-muted-foreground"
                style={{ top: i * ROW_PX }}
              >
                {pad(HOUR_START + i)}:00
              </div>
            ))}
          </div>

          {days.map((d) => {
            const key = isoDateBrt(d);
            const dayItems = items.filter((a) => isoDateBrt(new Date(a.starts_at)) === key);
            return (
              <div
                key={key}
                className="relative border-l border-border"
                style={{ height: (HOUR_END - HOUR_START) * ROW_PX }}
              >
                {Array.from({ length: HOUR_END - HOUR_START }, (_, i) => (
                  <button
                    key={i}
                    type="button"
                    disabled={!canEdit}
                    onClick={() => setCreating({ date: key, time: `${pad(HOUR_START + i)}:00` })}
                    className="absolute inset-x-0 border-t border-border/60 hover:bg-muted/40 disabled:hover:bg-transparent"
                    style={{ top: i * ROW_PX, height: ROW_PX }}
                    aria-label={`Agendar ${fmtDay(d)} às ${HOUR_START + i}h`}
                  />
                ))}
                {dayItems.map((a) => {
                  const t = brt(new Date(a.starts_at));
                  const top = (t.h - HOUR_START + t.min / 60) * ROW_PX;
                  const height = Math.max(22, (a.duration_minutes / 60) * ROW_PX - 2);
                  if (t.h < HOUR_START || t.h >= HOUR_END) return null;
                  return (
                    <button
                      key={a.id}
                      type="button"
                      onClick={() => setSelected(a)}
                      className="absolute inset-x-1 z-[1] overflow-hidden rounded-md bg-primary px-2 py-1 text-left text-[11px] leading-tight text-primary-foreground shadow-sm hover:opacity-90"
                      style={{ top: top + 1, height }}
                    >
                      <div className="font-semibold">{fmtTime(new Date(a.starts_at))}</div>
                      <div className="truncate">{contactLabel(a)}</div>
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>

      {/* Lista (celular, e resumo da semana) */}
      <div className="space-y-2 md:hidden">
        {upcoming.length === 0 && !loading && (
          <p className="py-8 text-center text-sm text-muted-foreground">Nenhum diagnóstico nesta semana.</p>
        )}
        {items.map((a) => (
          <button
            key={a.id}
            type="button"
            onClick={() => setSelected(a)}
            className="flex w-full items-center gap-3 rounded-lg border border-border p-3 text-left"
          >
            <CalendarDays className="size-5 shrink-0 text-primary" />
            <div className="min-w-0">
              <div className="text-sm font-medium">{contactLabel(a)}</div>
              <div className="text-xs text-muted-foreground">
                {WEEKDAYS[brt(new Date(a.starts_at)).wd]}, {fmtDay(new Date(a.starts_at))} às {fmtTime(new Date(a.starts_at))}
              </div>
            </div>
          </button>
        ))}
      </div>

      <AppointmentDetails
        appointment={selected}
        canEdit={canEdit}
        onClose={() => setSelected(null)}
        onReschedule={(a) => {
          setSelected(null);
          setCreating({ date: isoDateBrt(new Date(a.starts_at)), time: fmtTime(new Date(a.starts_at)), contactId: a.contact_id ?? undefined });
        }}
        onChanged={load}
      />
      <NewAppointmentDialog draft={creating} onClose={() => setCreating(null)} onCreated={load} />
    </div>
  );
}

function AppointmentDetails({
  appointment: a,
  canEdit,
  onClose,
  onReschedule,
  onChanged,
}: {
  appointment: Appointment | null;
  canEdit: boolean;
  onClose: () => void;
  onReschedule: (a: Appointment) => void;
  onChanged: () => Promise<void>;
}) {
  const [notify, setNotify] = useState(true);
  const [busy, setBusy] = useState(false);
  if (!a) return null;
  const start = new Date(a.starts_at);
  const past = start.getTime() < Date.now();

  const cancel = async () => {
    if (!window.confirm("Cancelar este diagnóstico? Ele sai do Google Agenda e os convidados são avisados.")) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/appointments/${a.id}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ notify }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Falha ao cancelar");
      toast.success("Diagnóstico cancelado.");
      onClose();
      await onChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Falha ao cancelar");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{contactLabel(a)}</DialogTitle>
          <DialogDescription>
            {WEEKDAYS[brt(start).wd]}, {fmtDay(start)} às {fmtTime(start)} ({a.duration_minutes} min, horário de Brasília)
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-sm">
          {a.contact?.phone && <div className="text-muted-foreground">WhatsApp: +{a.contact.phone}</div>}
          <div className="text-muted-foreground">Marcado por: {a.created_by === "ai" ? "IA (atendimento automático)" : "time (Agenda)"}</div>
          {a.calendar_error && <div className="text-destructive">Não entrou no Google Agenda: {a.calendar_error}</div>}
          <div className="flex flex-wrap gap-2">
            {a.meet_url && (
              <a href={a.meet_url} target="_blank" rel="noreferrer">
                <Button variant="outline" size="sm">
                  <Video className="size-4" /> Abrir Meet
                </Button>
              </a>
            )}
            {a.conversation_id && (
              <Link href={`/inbox?c=${a.conversation_id}`}>
                <Button variant="outline" size="sm">
                  <MessageSquare className="size-4" /> Ver conversa
                </Button>
              </Link>
            )}
          </div>
          {canEdit && !past && (
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <Switch checked={notify} onCheckedChange={setNotify} /> Avisar o lead no WhatsApp ao cancelar
            </label>
          )}
        </div>
        {canEdit && !past && (
          <DialogFooter>
            <Button variant="outline" onClick={() => onReschedule(a)} disabled={busy}>
              Remarcar
            </Button>
            <Button variant="destructive" onClick={cancel} disabled={busy}>
              {busy ? <Loader2 className="size-4 animate-spin" /> : <X className="size-4" />} Cancelar diagnóstico
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}

function NewAppointmentDialog({
  draft,
  onClose,
  onCreated,
}: {
  draft: { date: string; time: string; contactId?: string } | null;
  onClose: () => void;
  onCreated: () => Promise<void>;
}) {
  const supabase = useMemo(() => createClient(), []);
  const [search, setSearch] = useState("");
  const [options, setOptions] = useState<ContactOption[]>([]);
  const [contactId, setContactId] = useState<string | undefined>(undefined);
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const [notify, setNotify] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!draft) return;
    setDate(draft.date);
    setTime(draft.time);
    setContactId(draft.contactId);
    setSearch("");
    setNotify(true);
  }, [draft]);

  useEffect(() => {
    if (!draft) return;
    const term = search.trim().replace(/[^\p{L}\p{N} +@.\-_]/gu, "");
    const handle = setTimeout(async () => {
      let q = supabase.from("contacts").select("id, name, phone, company").order("updated_at", { ascending: false }).limit(20);
      if (term) q = q.or(`name.ilike.*${term}*,phone.ilike.*${term}*,company.ilike.*${term}*`);
      if (draft.contactId && !term) q = supabase.from("contacts").select("id, name, phone, company").eq("id", draft.contactId);
      const { data } = await q;
      setOptions((data as ContactOption[]) ?? []);
    }, 250);
    return () => clearTimeout(handle);
  }, [search, draft, supabase]);

  if (!draft) return null;

  const submit = async () => {
    setBusy(true);
    try {
      const res = await fetch("/api/appointments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contact_id: contactId, date, time, notify }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Falha ao agendar");
      toast.success(data.calendarError ? `Agendado, mas não entrou no Google Agenda: ${data.calendarError}` : "Diagnóstico agendado com Meet.");
      onClose();
      await onCreated();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Falha ao agendar");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{draft.contactId ? "Remarcar diagnóstico" : "Novo agendamento"}</DialogTitle>
          <DialogDescription>
            Cria o evento no Google Agenda com Meet, coloca o lead em &quot;Diagnóstico agendado&quot; e manda os lembretes.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="ag-contact">Contato</Label>
            <Input id="ag-contact" placeholder="Buscar por nome, empresa ou telefone" value={search} onChange={(e) => setSearch(e.target.value)} />
            <div className="max-h-44 space-y-1 overflow-y-auto">
              {options.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setContactId(c.id)}
                  className={cn(
                    "flex w-full items-center justify-between rounded-md border px-3 py-2 text-left text-sm",
                    contactId === c.id ? "border-primary bg-primary/10" : "border-border hover:bg-muted/50",
                  )}
                >
                  <span className="truncate">{c.name || c.company || c.phone}</span>
                  <span className="ml-2 shrink-0 text-xs text-muted-foreground">…{String(c.phone).slice(-4)}</span>
                </button>
              ))}
              {options.length === 0 && <p className="text-xs text-muted-foreground">Nenhum contato encontrado.</p>}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-2">
              <Label htmlFor="ag-date">Data</Label>
              <Input id="ag-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="ag-time">Horário (Brasília)</Label>
              <Input id="ag-time" type="time" step={900} value={time} onChange={(e) => setTime(e.target.value)} />
            </div>
          </div>
          <label className="flex items-center gap-2 text-sm text-muted-foreground">
            <Switch checked={notify} onCheckedChange={setNotify} /> Mandar confirmação com o link do Meet no WhatsApp
          </label>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            Fechar
          </Button>
          <Button onClick={submit} disabled={busy || !contactId || !date || !time}>
            {busy && <Loader2 className="size-4 animate-spin" />} Agendar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
