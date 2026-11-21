// Converte um modelo de mensagem (message_templates) em texto comum para
// contas conectadas por QR code, que não têm modelos aprovados pela Meta.
// O "modelo" vira só um texto salvo com variáveis {{1}}, {{2}}…

import type { MessageTemplate, TemplateButton } from '@/types'
import { renderTemplateBody } from './template-body'

export interface RenderedEvolutionTemplate {
  text: string
  /** Mídia do cabeçalho, se o modelo tiver uma (vai como legenda + arquivo). */
  media: { kind: 'image' | 'video' | 'document'; url: string } | null
}

function renderButtons(buttons: TemplateButton[] | undefined): string {
  if (!buttons || buttons.length === 0) return ''
  const lines = buttons.map((b) => {
    if (b.type === 'URL') return `👉 ${b.text}: ${b.url}`
    if (b.type === 'PHONE_NUMBER') return `📞 ${b.text}: ${b.phone_number}`
    if (b.type === 'COPY_CODE') return `🏷️ ${b.text}: ${b.example}`
    return `• ${b.text}`
  })
  return lines.join('\n')
}

export function renderTemplateForEvolution(args: {
  template?: MessageTemplate
  templateName: string
  bodyParams: string[]
  headerText?: string
  headerMediaUrl?: string
}): RenderedEvolutionTemplate {
  const t = args.template
  if (!t?.body_text) {
    throw new Error(
      `Modelo "${args.templateName}" não encontrado no CRM. Crie o modelo em Configurações → Modelos antes de enviar.`,
    )
  }
  const parts: string[] = []
  let media: RenderedEvolutionTemplate['media'] = null

  if (t.header_type === 'text' && t.header_content) {
    const header = args.headerText
      ? t.header_content.replace(/\{\{1\}\}/g, args.headerText)
      : t.header_content
    parts.push(`*${header}*`)
  } else if (t.header_type && t.header_type !== 'text') {
    const url = args.headerMediaUrl || t.header_media_url
    if (url) media = { kind: t.header_type, url }
  }

  parts.push(renderTemplateBody(t.body_text, args.bodyParams))
  if (t.footer_text) parts.push(`_${t.footer_text}_`)
  const buttons = renderButtons(t.buttons)
  if (buttons) parts.push(buttons)

  return { text: parts.join('\n\n'), media }
}
