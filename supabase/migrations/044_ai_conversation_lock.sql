-- 044 — Trava da IA por conversa: só um processo de resposta automática
-- por conversa de cada vez. Quem chega depois desiste; o processo ativo
-- confere as mensagens novas antes de enviar e responde considerando tudo.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS ai_lock_until TIMESTAMPTZ;
