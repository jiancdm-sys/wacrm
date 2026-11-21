-- ============================================================
-- 040 — WhatsApp por QR code (Evolution API): fila de disparos com
-- intervalo, limites anti-banimento e entrada de leads.
--
-- 1. whatsapp_config ganha os limites da fila (por conta):
--      janela de horário, limite diário, intervalo aleatório entre
--      envios, relógio do próximo envio e trava da fila.
-- 2. broadcasts ganha send_mode ('immediate' = envio pelo navegador,
--    como antes; 'queued' = fila no servidor) e paused.
-- 3. leads: registro de cada lead que entrou por formulário, landing
--    page, comentário no Instagram ou API — com origem e payload bruto.
-- ============================================================

ALTER TABLE whatsapp_config
  ADD COLUMN IF NOT EXISTS queue_window_start SMALLINT NOT NULL DEFAULT 8,
  ADD COLUMN IF NOT EXISTS queue_window_end SMALLINT NOT NULL DEFAULT 20,
  ADD COLUMN IF NOT EXISTS queue_daily_cap INTEGER NOT NULL DEFAULT 40,
  ADD COLUMN IF NOT EXISTS queue_min_interval_seconds INTEGER NOT NULL DEFAULT 60,
  ADD COLUMN IF NOT EXISTS queue_max_interval_seconds INTEGER NOT NULL DEFAULT 180,
  ADD COLUMN IF NOT EXISTS queue_next_send_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS queue_locked_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'whatsapp_config_queue_limits_check') THEN
    ALTER TABLE whatsapp_config
      ADD CONSTRAINT whatsapp_config_queue_limits_check CHECK (
        queue_window_start BETWEEN 0 AND 23
        AND queue_window_end BETWEEN 1 AND 24
        AND queue_window_start < queue_window_end
        AND queue_daily_cap BETWEEN 1 AND 2000
        AND queue_min_interval_seconds BETWEEN 10 AND 3600
        AND queue_max_interval_seconds BETWEEN queue_min_interval_seconds AND 7200
      );
  END IF;
END $$;

ALTER TABLE broadcasts
  ADD COLUMN IF NOT EXISTS send_mode TEXT NOT NULL DEFAULT 'immediate',
  ADD COLUMN IF NOT EXISTS paused BOOLEAN NOT NULL DEFAULT FALSE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'broadcasts_send_mode_check') THEN
    ALTER TABLE broadcasts
      ADD CONSTRAINT broadcasts_send_mode_check CHECK (send_mode IN ('immediate', 'queued'));
  END IF;
END $$;

-- A fila pega o destinatário pendente mais antigo das campanhas em fila.
CREATE INDEX IF NOT EXISTS idx_broadcasts_queued
  ON broadcasts(account_id, created_at)
  WHERE send_mode = 'queued' AND status = 'sending';

-- Contagem de envios do dia (limite diário).
CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_sent_at
  ON broadcast_recipients(sent_at)
  WHERE sent_at IS NOT NULL;

-- ============================================================
-- leads
-- ============================================================
CREATE TABLE IF NOT EXISTS leads (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  contact_id UUID REFERENCES contacts(id) ON DELETE SET NULL,
  deal_id UUID REFERENCES deals(id) ON DELETE SET NULL,
  -- 'meta_form' | 'landing_page' | 'instagram_comment' | 'api' | outro
  source TEXT NOT NULL,
  campaign TEXT,
  name TEXT,
  phone TEXT,
  email TEXT,
  instagram TEXT,
  -- Id externo (id do lead no Meta, id do comentário…) para não duplicar.
  external_id TEXT,
  payload JSONB,
  -- 'sent' | 'skipped' | 'failed' — primeira mensagem automática.
  first_message_status TEXT,
  first_message_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_external
  ON leads(account_id, source, external_id)
  WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_leads_account_created ON leads(account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_leads_contact ON leads(contact_id);

ALTER TABLE leads ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS leads_select ON leads;
CREATE POLICY leads_select ON leads FOR SELECT
  USING (is_account_member(account_id, 'viewer'));
