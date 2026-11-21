-- 043 — Código curto do agendamento, para o link "Salvar na sua agenda"
-- (pyros-crm.vercel.app/a/<código>) em vez do link gigante do Google.
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS short_code TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_appointments_short_code
  ON appointments(short_code) WHERE short_code IS NOT NULL;
