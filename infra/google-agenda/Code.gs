/**
 * Pyros CRM → Google Agenda (Apps Script, roda na conta jiancdm@gmail.com).
 *
 * Recebe do CRM (POST com JSON) pedidos para criar ou cancelar eventos
 * na agenda principal, com Google Meet e convidados.
 *
 * Configuração (uma vez):
 *  1. Serviços (+) → "Google Calendar API" (identificador: Calendar).
 *  2. Configurações do projeto → Propriedades do script → SECRET = <mesmo
 *     valor de GOOGLE_CALENDAR_SECRET na Vercel>.
 *  3. Implantar → Nova implantação → App da Web → Executar como: eu;
 *     Quem pode acessar: qualquer pessoa. Copie a URL /exec para
 *     GOOGLE_CALENDAR_SCRIPT_URL na Vercel.
 */
function doPost(e) {
  try {
    var body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var secret = PropertiesService.getScriptProperties().getProperty('SECRET');
    if (!secret || body.secret !== secret) return json_({ ok: false, error: 'unauthorized' });

    if (body.action === 'create') return json_(createEvent_(body));
    if (body.action === 'cancel') {
      Calendar.Events.remove('primary', String(body.eventId), { sendUpdates: 'all' });
      return json_({ ok: true });
    }
    if (body.action === 'ping') return json_({ ok: true, calendar: Session.getEffectiveUser().getEmail() });
    return json_({ ok: false, error: 'ação desconhecida' });
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  }
}

function createEvent_(b) {
  var attendees = (b.guests || []).map(function (email) { return { email: String(email) }; });
  var event = {
    summary: String(b.title || 'Diagnóstico Pyros'),
    description: String(b.description || ''),
    start: { dateTime: String(b.start), timeZone: 'America/Sao_Paulo' },
    end: { dateTime: String(b.end), timeZone: 'America/Sao_Paulo' },
    attendees: attendees,
    conferenceData: {
      createRequest: {
        requestId: Utilities.getUuid(),
        conferenceSolutionKey: { type: 'hangoutsMeet' }
      }
    },
    reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 30 }] }
  };
  var created = Calendar.Events.insert(event, 'primary', { conferenceDataVersion: 1, sendUpdates: 'all' });
  var meet = created.hangoutLink || '';
  if (!meet && created.conferenceData && created.conferenceData.entryPoints) {
    created.conferenceData.entryPoints.forEach(function (p) { if (p.entryPointType === 'video') meet = p.uri; });
  }
  return { ok: true, eventId: created.id, meetUrl: meet, htmlLink: created.htmlLink };
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
