"use client";

import { useEffect, useState } from "react";

export type WhatsAppProvider = "evolution" | "meta" | null;

// Cache por aba: o provedor da conta raramente muda.
let cached: WhatsAppProvider | undefined;
let inflight: Promise<WhatsAppProvider> | null = null;

function load(): Promise<WhatsAppProvider> {
  if (!inflight) {
    inflight = fetch("/api/whatsapp/evolution/connect", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        cached = (d?.provider as WhatsAppProvider) ?? null;
        return cached;
      })
      .catch(() => {
        inflight = null;
        return null;
      });
  }
  return inflight;
}

/**
 * Provedor do WhatsApp da conta: "evolution" (QR code) ou "meta" (API
 * oficial). Por QR code não existe a janela de 24h nem a obrigação de
 * usar modelos — a caixa de entrada usa isso para não bloquear o envio.
 */
export function useWhatsAppProvider(): WhatsAppProvider | undefined {
  const [provider, setProvider] = useState<WhatsAppProvider | undefined>(cached);
  useEffect(() => {
    if (cached !== undefined) return;
    let alive = true;
    load().then((p) => {
      if (alive) setProvider(p);
    });
    return () => {
      alive = false;
    };
  }, []);
  return provider;
}
