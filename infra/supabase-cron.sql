-- Agendador gratuito do Supabase (pg_cron + pg_net) chamando os "relógios"
-- do CRM a cada minuto. Rodar UMA vez no SQL Editor do Supabase,
-- trocando <SEGREDO> pelo valor de AUTOMATION_CRON_SECRET da Vercel.
-- (Não commitar este arquivo com o segredo preenchido.)

create extension if not exists pg_cron;
create extension if not exists pg_net;

select vault.create_secret('<SEGREDO>', 'crm_cron_secret')
where not exists (select 1 from vault.secrets where name = 'crm_cron_secret');

create or replace function public.crm_cron_call(path text)
returns void language plpgsql security definer set search_path = public as $$
declare s text;
begin
  select decrypted_secret into s from vault.decrypted_secrets where name = 'crm_cron_secret';
  perform net.http_get(
    url := 'https://pyros-crm.vercel.app' || path,
    headers := jsonb_build_object('x-cron-secret', s),
    timeout_milliseconds := 60000
  );
end $$;
revoke all on function public.crm_cron_call(text) from public, anon, authenticated;

select cron.unschedule(jobname) from cron.job where jobname like 'crm-%';
select cron.schedule('crm-broadcast-tick', '* * * * *', $$select public.crm_cron_call('/api/cron/broadcast-tick')$$);
select cron.schedule('crm-automations',   '* * * * *', $$select public.crm_cron_call('/api/automations/cron')$$);
select cron.schedule('crm-flows',         '* * * * *', $$select public.crm_cron_call('/api/flows/cron')$$);
-- Limpa o histórico do pg_cron/pg_net para não encher os 500 MB do plano gratuito.
select cron.schedule('crm-cleanup', '13 4 * * *', $$
  delete from cron.job_run_details where end_time < now() - interval '2 days';
  delete from net._http_response where created < now() - interval '1 day';
$$);
