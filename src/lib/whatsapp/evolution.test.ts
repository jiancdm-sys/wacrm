import { describe, expect, it } from 'vitest'

import {
  translateUpsert,
  translateStatusUpdates,
  phoneFromKey,
  isOptOutText,
  normalizeEvent,
} from './evolution-inbound'
import { matchNumberedMenuReply, renderNumberedMenu, isEvolutionNumber } from './evolution-api'
import { insideWindow, localClock, nextInterval } from './broadcast-queue'
import { normalizeBrazilPhone, firstName, instagramHandleFromText, leadInputFromBody } from '@/lib/leads/intake'

describe('evolution inbound', () => {
  it('traduz texto simples', () => {
    const t = translateUpsert({
      key: { remoteJid: '5547999990000@s.whatsapp.net', fromMe: false, id: 'ABC' },
      pushName: 'Ana',
      message: { conversation: 'oi' },
      messageTimestamp: 1700000000,
    })
    expect(t?.phone).toBe('5547999990000')
    expect(t?.message.type).toBe('text')
    expect(t?.message.text?.body).toBe('oi')
    expect(t?.contactName).toBe('Ana')
  })

  it('usa senderPn quando o jid é @lid', () => {
    expect(phoneFromKey({ remoteJid: '123@lid', senderPn: '5547988887777@s.whatsapp.net' })).toBe('5547988887777')
    expect(phoneFromKey({ remoteJid: '123@lid' })).toBeNull()
  })

  it('ignora grupos, status e mensagens nossas', () => {
    expect(translateUpsert({ key: { remoteJid: '1203@g.us', id: 'x' }, message: { conversation: 'a' } })).toBeNull()
    expect(translateUpsert({ key: { remoteJid: 'status@broadcast', id: 'x' }, message: { conversation: 'a' } })).toBeNull()
    expect(translateUpsert({ key: { remoteJid: '5547999990000@s.whatsapp.net', id: 'x', fromMe: true }, message: { conversation: 'a' } })).toBeNull()
  })

  it('traduz imagem com legenda e mensagem temporária', () => {
    const t = translateUpsert({
      key: { remoteJid: '5547999990000@s.whatsapp.net', id: 'IMG' },
      message: { ephemeralMessage: { message: { imageMessage: { caption: 'foto', mimetype: 'image/jpeg' } } } },
    })
    expect(t?.message.type).toBe('image')
    expect(t?.message.image?.caption).toBe('foto')
    expect(t?.mediaKind).toBe('image')
  })

  it('traduz resposta citada (contexto)', () => {
    const t = translateUpsert({
      key: { remoteJid: '5547999990000@s.whatsapp.net', id: 'R' },
      message: { extendedTextMessage: { text: 'sim', contextInfo: { stanzaId: 'ORIG' } } },
    })
    expect(t?.message.context?.id).toBe('ORIG')
  })

  it('traduz status de entrega', () => {
    const ups = translateStatusUpdates([
      { keyId: 'M1', remoteJid: '5547999990000@s.whatsapp.net', fromMe: true, status: 'DELIVERY_ACK' },
      { keyId: 'M2', fromMe: true, status: 'READ' },
      { keyId: 'M3', fromMe: false, status: 'READ' },
    ])
    expect(ups.map((u) => [u.messageId, u.status])).toEqual([
      ['M1', 'delivered'],
      ['M2', 'read'],
    ])
  })

  it('reconhece pedidos de saída', () => {
    expect(isOptOutText('SAIR')).toBe(true)
    expect(isOptOutText('Não quero mais')).toBe(true)
    expect(isOptOutText('quero saber mais')).toBe(false)
  })

  it('normaliza nome do evento', () => {
    expect(normalizeEvent('MESSAGES_UPSERT')).toBe('messages.upsert')
  })
})

describe('menu numerado', () => {
  const options = [
    { id: 'agendar', title: 'Agendar uma conversa' },
    { id: 'precos', title: 'Ver preços' },
    { id: 'humano', title: 'Falar com alguém' },
  ]
  it('renderiza e casa respostas', () => {
    expect(renderNumberedMenu({ bodyText: 'Como posso ajudar?', options })).toContain('*2* - Ver preços')
    expect(matchNumberedMenuReply('2', options)?.id).toBe('precos')
    expect(matchNumberedMenuReply('opção 3', options)?.id).toBe('humano')
    expect(matchNumberedMenuReply('ver precos', options)?.id).toBe('precos')
    expect(matchNumberedMenuReply('9', options)).toBeNull()
    expect(matchNumberedMenuReply('quanto custa o tráfego pago?', options)).toBeNull()
  })
  it('detecta número por QR', () => {
    expect(isEvolutionNumber('evo:pyros-1')).toBe(true)
    expect(isEvolutionNumber('1234567890')).toBe(false)
  })
})

describe('fila de disparos', () => {
  const cfg = {
    queue_window_start: 8,
    queue_window_end: 20,
    queue_daily_cap: 40,
    queue_min_interval_seconds: 60,
    queue_max_interval_seconds: 180,
  }
  it('respeita a janela no horário de Brasília', () => {
    // 12:00 UTC = 09:00 em São Paulo
    expect(insideWindow(cfg, new Date('2026-12-01T12:00:00Z'))).toBe(true)
    // 23:30 UTC = 20:30 em São Paulo
    expect(insideWindow(cfg, new Date('2026-12-01T23:30:00Z'))).toBe(false)
    expect(localClock(new Date('2026-12-01T12:00:00Z')).dayStartUtc.toISOString()).toBe('2026-12-01T03:00:00.000Z')
  })
  it('sorteia intervalo dentro do limite', () => {
    expect(nextInterval(cfg, () => 0)).toBe(60_000)
    expect(nextInterval(cfg, () => 1)).toBe(180_000)
  })
})

describe('leads', () => {
  it('normaliza telefone brasileiro', () => {
    expect(normalizeBrazilPhone('(47) 99999-0000')).toBe('5547999990000')
    expect(normalizeBrazilPhone('+55 47 3433-1234')).toBe('554734331234')
    expect(normalizeBrazilPhone('047999990000')).toBe('5547999990000')
    expect(normalizeBrazilPhone('123')).toBeNull()
  })
  it('primeiro nome', () => {
    expect(firstName('ANA maria')).toBe('Ana')
    expect(firstName('')).toBe('')
  })
  it('acha @ do Instagram na mensagem do link', () => {
    expect(instagramHandleFromText('Oi! Vim pelo Instagram (@dra.julia_1) - DEZEMBRO')).toBe('dra.julia_1')
    expect(instagramHandleFromText('oi tudo bem')).toBeNull()
  })
  it('lê corpo de formulário do Meta via n8n', () => {
    const i = leadInputFromBody({ full_name: 'Ana', phone_number: '+5547999990000', form_name: 'Black', leadgen_id: '77' }, { source: 'meta_form' })
    expect(i).toMatchObject({ source: 'meta_form', name: 'Ana', campaign: 'Black', externalId: '77' })
  })
})
