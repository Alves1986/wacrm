# Migrations — numeração deste fork

Este fork reaplicou o provedor WhatsApp QR (WA-AKG) sobre o upstream
(ArnasDon/wacrm). As migrations `027_whatsapp_provider_gateway.sql` e
`028_gateway_webhook_secret.sql` são do fork e **já estavam aplicadas
em produção** antes da incorporação, então ocupam 027/028. As 46
migrations do upstream que colidiam (027–074, sem 050/056 na origem)
foram renumeradas para **029–074**, em sequência contínua e na mesma
ordem interna; os nomes foram mantidos. De 057 em diante o número
coincide com o upstream.

Referências `migration NNN` no código e dentro das migrations foram
atualizadas para a numeração deste fork. O `CHANGELOG.md` continua com
a numeração do upstream — use a tabela abaixo para traduzir.

## Ordem de aplicação em produção

1. Backup do banco.
2. `027`/`028` já aplicadas — não reaplicar (são idempotentes, mas não
   é necessário).
3. Aplicar `029` → `074` em ordem. O lote final (`071`–`074`) exige o
   código novo já no ar antes: se `074` (esconder segredos) rodar com
   código antigo, envio/templates/IA param.
4. `072` pode parar pedindo correção manual se houver conversa
   apontando para contato de outra conta. `073` desliga webhooks de
   ex-membros — conferir o webhook do WA-AKG depois.

## Equivalência upstream → fork

| Upstream | Fork |
|---|---|
| `027_notifications.sql` | `029_notifications.sql` |
| `028_webhook_endpoints.sql` | `030_webhook_endpoints.sql` |
| `029_ai_reply.sql` | `031_ai_reply.sql` |
| `030_ai_knowledge.sql` | `032_ai_knowledge.sql` |
| `031_ai_reply_slot_grant.sql` | `033_ai_reply_slot_grant.sql` |
| `032_fix_ai_knowledge_membership.sql` | `034_fix_ai_knowledge_membership.sql` |
| `033_ai_reply_polish.sql` | `035_ai_reply_polish.sql` |
| `034_fix_profiles_update_rls.sql` | `036_fix_profiles_update_rls.sql` |
| `035_interactive_messages.sql` | `037_interactive_messages.sql` |
| `036_conversation_contact_dedup.sql` | `038_conversation_contact_dedup.sql` |
| `037_webhook_broadcast_reliability.sql` | `039_webhook_broadcast_reliability.sql` |
| `038_broadcast_resume.sql` | `040_broadcast_resume.sql` |
| `039_inbound_media_mirror.sql` | `041_inbound_media_mirror.sql` |
| `040_contact_business_scoped_user_id.sql` | `042_contact_business_scoped_user_id.sql` |
| `041_fix_broadcast_contact_id_ambiguity.sql` | `043_fix_broadcast_contact_id_ambiguity.sql` |
| `042_message_failure_reason.sql` | `044_message_failure_reason.sql` |
| `043_storage_scoped_select.sql` | `045_storage_scoped_select.sql` |
| `044_internal_definer_grants.sql` | `046_internal_definer_grants.sql` |
| `045_automation_wait_for_reply.sql` | `047_automation_wait_for_reply.sql` |
| `046_ai_openai_compatible.sql` | `048_ai_openai_compatible.sql` |
| `047_account_membership_integrity.sql` | `049_account_membership_integrity.sql` |
| `048_quick_reply_content_matches_kind.sql` | `050_quick_reply_content_matches_kind.sql` |
| `049_broadcast_params_jsonb.sql` | `051_broadcast_params_jsonb.sql` |
| `051_automation_pending_integrity.sql` | `052_automation_pending_integrity.sql` |
| `052_flow_run_integrity.sql` | `053_flow_run_integrity.sql` |
| `053_ai_reply_integrity.sql` | `054_ai_reply_integrity.sql` |
| `054_webhook_status_integrity.sql` | `055_webhook_status_integrity.sql` |
| `055_authz_membership_holes.sql` | `056_authz_membership_holes.sql` |
| `057_message_templates_account_unique.sql` | `057_message_templates_account_unique.sql` |
| `058_engine_race_gaps.sql` | `058_engine_race_gaps.sql` |
| `059_dashboard_overview.sql` | `059_dashboard_overview.sql` |
| `060_inbound_unsupported_reason.sql` | `060_inbound_unsupported_reason.sql` |
| `061_leave_account.sql` | `061_leave_account.sql` |
| `062_filter_contacts_by_phone_country.sql` | `062_filter_contacts_by_phone_country.sql` |
| `063_contact_referral_source.sql` | `063_contact_referral_source.sql` |
| `064_explicit_api_grants.sql` | `064_explicit_api_grants.sql` |
| `065_one_pending_wait_per_contact_step.sql` | `065_one_pending_wait_per_contact_step.sql` |
| `066_messages_agent_insert_only.sql` | `066_messages_agent_insert_only.sql` |
| `067_whatsapp_config_identity_server_only.sql` | `067_whatsapp_config_identity_server_only.sql` |
| `068_deals_same_account_pipeline.sql` | `068_deals_same_account_pipeline.sql` |
| `069_private_storage_buckets.sql` | `069_private_storage_buckets.sql` |
| `070_whatsapp_config_app_secret_binding.sql` | `070_whatsapp_config_app_secret_binding.sql` |
| `071_guard_automation_loops.sql` | `071_guard_automation_loops.sql` |
| `072_same_account_row_links.sql` | `072_same_account_row_links.sql` |
| `073_former_admin_access.sql` | `073_former_admin_access.sql` |
| `074_hide_stored_secrets.sql` | `074_hide_stored_secrets.sql` |
