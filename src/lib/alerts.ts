// Alertas operacionais (WhatsApp desconectado, fila travada…) via Telegram.
// Sem TELEGRAM_BOT_TOKEN / TELEGRAM_ALERT_CHAT_ID configurados, só registra
// no log. Nunca lança erro: alerta é sempre "melhor esforço".

export async function sendOpsAlert(text: string): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN
  const chatId = process.env.TELEGRAM_ALERT_CHAT_ID
  console.warn('[alerta]', text)
  if (!token || !chatId) return
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: `⚠️ Pyros CRM\n${text}` }),
      signal: AbortSignal.timeout(10_000),
    })
  } catch (err) {
    console.error('[alerta] falha ao enviar para o Telegram:', err instanceof Error ? err.message : err)
  }
}
