-- ============================================================
-- 042 — Agendamentos (diagnósticos marcados pela IA ou pelo time).
--
-- Cada agendamento guarda o evento do Google Agenda (com Meet) e quando
-- os lembretes de WhatsApp foram enviados (véspera 18h e 1h antes).
-- ============================================================
CREATE TABLE IF NOT EXISTS appointments (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  contact_id UUID REFERENCES contacts(id) ON DELETE SET NULL,
  conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
  deal_id UUID REFERENCES deals(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  starts_at TIMESTAMPTZ NOT NULL,
  duration_minutes INTEGER NOT NULL DEFAULT 30,
  -- 'scheduled' | 'cancelled' | 'rescheduled' | 'done'
  status TEXT NOT NULL DEFAULT 'scheduled',
  meet_url TEXT,
  calendar_event_id TEXT,
  calendar_error TEXT,
  created_by TEXT NOT NULL DEFAULT 'ai',
  reminder_eve_sent_at TIMESTAMPTZ,
  reminder_hour_sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'appointments_status_check') THEN
    ALTER TABLE appointments ADD CONSTRAINT appointments_status_check
      CHECK (status IN ('scheduled', 'cancelled', 'rescheduled', 'done'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_appointments_upcoming
  ON appointments(starts_at) WHERE status = 'scheduled';
CREATE INDEX IF NOT EXISTS idx_appointments_contact ON appointments(contact_id);

ALTER TABLE appointments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS appointments_select ON appointments;
CREATE POLICY appointments_select ON appointments FOR SELECT
  USING (is_account_member(account_id, 'viewer'));
