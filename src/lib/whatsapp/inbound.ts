import type { SupabaseClient } from '@supabase/supabase-js'
import { normalizePhone } from '@/lib/whatsapp/phone-utils'
import { isPlaceholderContactName } from '@/lib/whatsapp/wa-identity'
import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe'
import { claimFirstInboundMessage } from '@/lib/conversations/first-inbound'
import { reopenClosedConversation } from '@/lib/conversations/reopen'
import { flagBroadcastReply } from '@/lib/whatsapp/broadcast-recipient-webhook'
import { applyPendingMessageStatuses } from '@/lib/whatsapp/message-status-sync'
import { runAutomationsForTrigger, resumeAwaitingReply } from '@/lib/automations/engine'
import { dispatchInboundToFlows } from '@/lib/flows/engine'
import { dispatchInboundToAiReply } from '@/lib/ai/auto-reply'
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver'

/**
 * Inbound ingestion for the WA-AKG (QR/Baileys) provider.
 *
 * Adaptation note (rebase onto the current upstream): the fork had
 * extracted the Meta webhook into a shared `inbound.ts` that both
 * providers fed. The upstream has since hardened its Meta route in
 * place and extracted the reusable pieces into helpers —
 * `claimFirstInboundMessage` (race-proof first-inbound claim),
 * `bump_conversation_on_inbound` RPC (atomic unread bump, migration
 * 039), `reopenClosedConversation`, `flagBroadcastReply`,
 * `applyMessageStatus`/`applyPendingMessageStatuses` (forward-only,
 * account-scoped), keep-saved-contact-names via
 * `isPlaceholderContactName`, conversation dedupe (migration 038)
 * and idempotent message upsert on (conversation_id, message_id)
 * (migration 039). Refactoring the 1.4k-line Meta route back into a
 * shared pipeline would risk regressing all of that, so this module
 * is the QR-side ingestion built on the SAME helpers and mirroring
 * the Meta route's ordering/semantics step for step:
 *
 *   contact (saved name never clobbered by pushName) → conversation
 *   (oldest-first, race re-resolve) → conversation.created webhook →
 *   idempotent upsert (replay = no-op, no dispatch) → first-inbound
 *   claim → atomic bump → reopen → broadcast-reply flag → flows →
 *   resume-awaiting-reply → automations → AI auto-reply →
 *   message.received webhook.
 *
 * Provider-specific concerns stay in the route: HMAC verification,
 * envelope parsing (`wa-akg-webhook.ts`) and media transfer. The
 * route hands over a normalised message whose `mediaUrl` already
 * points at the private `chat-media` proxy route (or null when the
 * transfer failed — media failure never blocks ingestion).
 */

export interface NormalizedInboundMessage {
  /** Provider-side message id (Baileys key id). */
  messageId: string
  /** Sender phone, any format — normalised inside. */
  senderPhone: string
  /** WhatsApp pushName, or null when the gateway sent none. Null
   *  must never overwrite a saved contact name. */
  senderName: string | null
  /** Raw provider type ('text', 'image', 'sticker', ...). Mapped
   *  onto the messages.content_type CHECK set inside. */
  rawType: string
  contentText: string | null
  /** Private media proxy URL (`/api/media/chat-media/...`) or null. */
  mediaUrl: string | null
  /** MIME type of the stored media, when known. */
  mediaType: string | null
  interactiveReplyId?: string | null
  /** Provider-side id of the quoted message, if this is a reply. */
  replyToMessageId?: string | null
  /** ISO timestamp of the message itself. */
  timestampIso: string
}

export interface NormalizedOutboundMessage {
  messageId: string
  /** The other party's phone, any format — normalised inside. */
  receiverPhone: string
  rawType: string
  contentText: string | null
  mediaUrl: string | null
  mediaType: string | null
  replyToMessageId?: string | null
  timestampIso: string
}

export interface IngestResult {
  outcome: 'inserted' | 'duplicate' | 'error'
  messageRowId?: string
  conversationId?: string
  contactId?: string
}

export interface IngestContext {
  accountId: string
  /** Audit / sender-of-record for NOT NULL user_id FKs — the admin
   *  who saved the WhatsApp config. */
  configOwnerUserId: string
}

// The messages.content_type CHECK constraint (widened in migration 010
// to add 'interactive' for button/list taps) allows:
//   text, image, document, audio, video, location, template, interactive
const ALLOWED_CONTENT_TYPES = new Set([
  'text', 'image', 'document', 'audio', 'video',
  'location', 'template', 'interactive',
])

export function mapContentType(rawType: string): string {
  return ALLOWED_CONTENT_TYPES.has(rawType)
    ? rawType
    : rawType === 'sticker'
      ? 'image' // stickers are images
      : 'text' // unknown → text fallback
}

export async function ingestInboundMessage(
  admin: SupabaseClient,
  ctx: IngestContext,
  message: NormalizedInboundMessage,
): Promise<IngestResult> {
  const senderPhone = normalizePhone(message.senderPhone)

  const contactOutcome = await findOrCreateContact(
    admin,
    ctx.accountId,
    ctx.configOwnerUserId,
    senderPhone,
    message.senderName,
  )
  if (!contactOutcome) return { outcome: 'error' }
  const contactRecord = contactOutcome.contact

  const convResult = await findOrCreateConversation(
    admin,
    ctx.accountId,
    ctx.configOwnerUserId,
    contactRecord.id,
  )
  if (!convResult) return { outcome: 'error' }
  const conversation = convResult.conversation

  // Same ordering as the Meta route: conversation.created fires as
  // soon as the thread opens, before message.received.
  if (convResult.created) {
    await dispatchWebhookEvent(admin, ctx.accountId, 'conversation.created', {
      conversation_id: conversation.id,
      contact_id: contactRecord.id,
    })
  }

  let replyToInternalId: string | null = null
  if (message.replyToMessageId) {
    replyToInternalId = await lookupInternalIdByProviderId(
      admin,
      message.replyToMessageId,
      conversation.id,
    )
    if (!replyToInternalId) {
      console.warn(
        '[inbound] reply context parent not found:',
        message.replyToMessageId,
      )
    }
  }

  const contentType = mapContentType(message.rawType)

  // Idempotent insert, exactly like the Meta route: the unique index
  // on (conversation_id, message_id) (migration 039) makes a gateway
  // redelivery conflict, `ignoreDuplicates` turns it into ON CONFLICT
  // DO NOTHING, and `.select()` returns a row ONLY on a genuine first
  // insert. This boundary sits before the unread bump and all
  // dispatch, so a replay never double-fires anything.
  const { data: insertedRows, error: msgError } = await admin
    .from('messages')
    .upsert(
      {
        conversation_id: conversation.id,
        sender_type: 'customer',
        content_type: contentType,
        content_text: message.contentText,
        media_url: message.mediaUrl,
        media_type: message.mediaType,
        message_id: message.messageId,
        status: 'delivered',
        created_at: message.timestampIso,
        reply_to_message_id: replyToInternalId,
        interactive_reply_id: message.interactiveReplyId ?? null,
      },
      { onConflict: 'conversation_id,message_id', ignoreDuplicates: true },
    )
    .select('id')

  if (msgError) {
    console.error('Error inserting message:', msgError)
    return { outcome: 'error' }
  }

  if (!insertedRows || insertedRows.length === 0) {
    console.info(
      '[inbound] duplicate inbound message ignored (idempotent replay):',
      message.messageId,
    )
    return {
      outcome: 'duplicate',
      conversationId: conversation.id,
      contactId: contactRecord.id,
    }
  }

  // Race-proof first-inbound claim (atomic conditional UPDATE) —
  // replaces the fork's count-before-insert, which two concurrent
  // deliveries could both pass.
  const isFirstInboundMessage = await claimFirstInboundMessage(
    admin,
    conversation,
    message.timestampIso,
  )

  // Atomic unread bump + last-message summary (migration 039 RPC),
  // not a read-modify-write of the snapshot loaded above.
  const { error: convError } = await admin.rpc('bump_conversation_on_inbound', {
    p_conversation_id: conversation.id,
    p_last_message_text: message.contentText || `[${message.rawType}]`,
  })
  if (convError) {
    console.error('Error updating conversation:', convError)
  }

  await reopenClosedConversation(admin, conversation)

  // Best-effort: a QR account has no broadcasts of its own, but a
  // contact may still sit on a recipient row from a Meta era.
  try {
    await flagBroadcastReply(admin, ctx.accountId, contactRecord.id)
  } catch (err) {
    console.error('flagBroadcastReply failed:', err)
  }

  await dispatchInbound(admin, ctx, {
    contactId: contactRecord.id,
    conversationId: conversation.id,
    contactWasCreated: contactOutcome.wasCreated,
    isFirstInboundMessage,
    contentType,
    message,
  })

  return {
    outcome: 'inserted',
    messageRowId: insertedRows[0].id,
    conversationId: conversation.id,
    contactId: contactRecord.id,
  }
}

/**
 * Flow runner + awaiting-reply resume + automation triggers + AI
 * auto-reply + message.received webhook, mirroring the Meta route's
 * suppression rules: a consumed message (flow or parked automation)
 * suppresses the content-level triggers and AI; relationship-level
 * triggers (new_contact_created / first_inbound_message) always fire.
 * Everything is awaited — the caller runs inside `after()`, which
 * only keeps the function alive for promises it can see.
 */
async function dispatchInbound(
  admin: SupabaseClient,
  ctx: IngestContext,
  args: {
    contactId: string
    conversationId: string
    contactWasCreated: boolean
    isFirstInboundMessage: boolean
    contentType: string
    message: NormalizedInboundMessage
  },
) {
  const { message } = args
  const interactiveReplyId = message.interactiveReplyId ?? null

  const flowResult = await dispatchInboundToFlows({
    accountId: ctx.accountId,
    userId: ctx.configOwnerUserId,
    contactId: args.contactId,
    conversationId: args.conversationId,
    message: interactiveReplyId
      ? {
          kind: 'interactive_reply',
          reply_id: interactiveReplyId,
          reply_title: message.contentText ?? '',
          meta_message_id: message.messageId,
        }
      : {
          kind: 'text',
          text: message.contentText ?? '',
          meta_message_id: message.messageId,
        },
    isFirstInboundMessage: args.isFirstInboundMessage,
  })
  const flowConsumed = flowResult.consumed

  const inboundText = message.contentText ?? ''

  const automationConsumed = flowConsumed
    ? false
    : await resumeAwaitingReply({
        accountId: ctx.accountId,
        contactId: args.contactId,
        context: {
          message_text: inboundText,
          conversation_id: args.conversationId,
          interactive_reply_id: interactiveReplyId ?? undefined,
        },
      })
  const contentConsumed = flowConsumed || automationConsumed

  const automationTriggers: (
    | 'new_contact_created'
    | 'first_inbound_message'
    | 'new_message_received'
    | 'keyword_match'
    | 'interactive_reply'
  )[] = []
  if (!contentConsumed) {
    automationTriggers.push('new_message_received', 'keyword_match')
    if (interactiveReplyId) {
      automationTriggers.push('interactive_reply')
    }
  }
  if (args.contactWasCreated) automationTriggers.unshift('new_contact_created')
  if (args.isFirstInboundMessage) automationTriggers.unshift('first_inbound_message')
  for (const triggerType of automationTriggers) {
    await runAutomationsForTrigger({
      accountId: ctx.accountId,
      triggerType,
      contactId: args.contactId,
      context: {
        message_text: inboundText,
        conversation_id: args.conversationId,
        interactive_reply_id: interactiveReplyId ?? undefined,
      },
    }).catch((err) => console.error('[automations] dispatch failed:', err))
  }

  if (!contentConsumed && !interactiveReplyId && inboundText.trim()) {
    await dispatchInboundToAiReply({
      accountId: ctx.accountId,
      conversationId: args.conversationId,
      contactId: args.contactId,
      configOwnerUserId: ctx.configOwnerUserId,
      inboundMessageId: message.messageId,
    })
  }

  await dispatchWebhookEvent(admin, ctx.accountId, 'message.received', {
    conversation_id: args.conversationId,
    contact_id: args.contactId,
    whatsapp_message_id: message.messageId,
    content_type: args.contentType,
    text: message.contentText,
  })
}

/**
 * Persist an outbound echo (WA-AKG `message.sent`): a message the
 * account's own number sent from the phone (or through wacrm).
 * Deduped by the same (conversation_id, message_id) upsert so the
 * echo of a wacrm-sent message doesn't double-insert. No unread
 * bump, no automation/flow dispatch — those only react to inbound.
 */
export async function ingestOutboundMessage(
  admin: SupabaseClient,
  ctx: IngestContext,
  message: NormalizedOutboundMessage,
): Promise<IngestResult> {
  const receiverPhone = normalizePhone(message.receiverPhone)

  const contactOutcome = await findOrCreateContact(
    admin,
    ctx.accountId,
    ctx.configOwnerUserId,
    receiverPhone,
    null,
  )
  if (!contactOutcome) return { outcome: 'error' }
  const contactRecord = contactOutcome.contact

  const convResult = await findOrCreateConversation(
    admin,
    ctx.accountId,
    ctx.configOwnerUserId,
    contactRecord.id,
  )
  if (!convResult) return { outcome: 'error' }
  const conversation = convResult.conversation

  if (convResult.created) {
    await dispatchWebhookEvent(admin, ctx.accountId, 'conversation.created', {
      conversation_id: conversation.id,
      contact_id: contactRecord.id,
    })
  }

  let replyToInternalId: string | null = null
  if (message.replyToMessageId) {
    replyToInternalId = await lookupInternalIdByProviderId(
      admin,
      message.replyToMessageId,
      conversation.id,
    )
  }

  const { data: insertedRows, error: msgError } = await admin
    .from('messages')
    .upsert(
      {
        conversation_id: conversation.id,
        sender_type: 'agent',
        sender_id: ctx.configOwnerUserId,
        content_type: mapContentType(message.rawType),
        content_text: message.contentText,
        media_url: message.mediaUrl,
        media_type: message.mediaType,
        message_id: message.messageId,
        status: 'sent',
        created_at: message.timestampIso,
        reply_to_message_id: replyToInternalId,
      },
      { onConflict: 'conversation_id,message_id', ignoreDuplicates: true },
    )
    .select('id')

  if (msgError) {
    console.error('Error inserting outbound echo message:', msgError)
    return { outcome: 'error' }
  }

  if (!insertedRows || insertedRows.length === 0) {
    return {
      outcome: 'duplicate',
      conversationId: conversation.id,
      contactId: contactRecord.id,
    }
  }

  const { error: convError } = await admin
    .from('conversations')
    .update({
      last_message_text: message.contentText || `[${message.rawType}]`,
      last_message_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', conversation.id)
  if (convError) {
    console.error('Error updating conversation (outbound echo):', convError)
  }

  // A message.status event can beat the echo here; the upstream
  // parks those (pending_message_statuses) and this applies them
  // forward-only, account-scoped, now that the row exists.
  await applyPendingMessageStatuses(admin, ctx.accountId, message.messageId)

  return {
    outcome: 'inserted',
    messageRowId: insertedRows[0].id,
    conversationId: conversation.id,
    contactId: contactRecord.id,
  }
}

/**
 * Resolve a provider-side message_id into the matching internal
 * UUID, scoped to one conversation. Returns null when we never
 * received the parent (e.g. a swipe-reply to an older message).
 */
async function lookupInternalIdByProviderId(
  admin: SupabaseClient,
  providerId: string,
  conversationId: string,
): Promise<string | null> {
  const { data, error } = await admin
    .from('messages')
    .select('id')
    .eq('message_id', providerId)
    .eq('conversation_id', conversationId)
    .maybeSingle()
  if (error) {
    console.error('[inbound] lookupInternalIdByProviderId failed:', error.message)
    return null
  }
  return data?.id ?? null
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ContactRow = any

interface ContactOutcome {
  contact: ContactRow
  wasCreated: boolean
}

async function findOrCreateContact(
  admin: SupabaseClient,
  accountId: string,
  configOwnerUserId: string,
  phone: string,
  // pushName when the provider supplied one; null otherwise. Only a
  // real profile name may replace a placeholder — a saved name is
  // never overwritten (keep-saved-contact-names, upstream #833).
  profileName: string | null,
): Promise<ContactOutcome | null> {
  const existingContact = await findExistingContact(admin, accountId, phone)

  if (existingContact) {
    if (
      profileName &&
      profileName !== existingContact.name &&
      isPlaceholderContactName(existingContact)
    ) {
      const { data: updated, error: updateError } = await admin
        .from('contacts')
        .update({ name: profileName, updated_at: new Date().toISOString() })
        .eq('id', existingContact.id)
        .select()
        .maybeSingle()
      if (updateError) {
        console.error('[inbound] contact name backfill failed:', updateError.message)
      } else if (updated) {
        return { contact: updated, wasCreated: false }
      }
    }
    return { contact: existingContact, wasCreated: false }
  }

  const { data: newContact, error: createError } = await admin
    .from('contacts')
    .insert({
      account_id: accountId,
      user_id: configOwnerUserId,
      phone,
      name: profileName || phone,
    })
    .select()
    .single()

  if (createError) {
    // Lost a race: a concurrent delivery created this contact between
    // our lookup and insert and the unique index (migration 022)
    // rejected the duplicate. Re-resolve instead of dropping.
    if (isUniqueViolation(createError)) {
      const raced = await findExistingContact(admin, accountId, phone)
      if (raced) return { contact: raced, wasCreated: false }
    }
    console.error('Error creating contact:', createError)
    return null
  }

  return { contact: newContact, wasCreated: true }
}

async function findOrCreateConversation(
  admin: SupabaseClient,
  accountId: string,
  configOwnerUserId: string,
  contactId: string,
) {
  // Oldest-first, limit 1 — never `.single()`: with pre-existing
  // duplicates `.single()` errors and the old code inserted yet
  // another conversation, snowballing (upstream issue #363). This
  // resolves to the same canonical survivor migration 038 keeps.
  const { data: existingRows, error: findError } = await admin
    .from('conversations')
    .select('*')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .order('created_at', { ascending: true })
    .limit(1)

  if (findError) {
    console.error('Error finding conversation:', findError)
    return null
  }

  if (existingRows && existingRows.length > 0) {
    return { conversation: existingRows[0], created: false }
  }

  const { data: newConv, error: createError } = await admin
    .from('conversations')
    .insert({
      account_id: accountId,
      user_id: configOwnerUserId,
      contact_id: contactId,
    })
    .select()
    .single()

  if (createError) {
    // Lost a race against migration 038's unique (account_id,
    // contact_id) index: re-resolve the winning row.
    if (isUniqueViolation(createError)) {
      const { data: raced } = await admin
        .from('conversations')
        .select('*')
        .eq('account_id', accountId)
        .eq('contact_id', contactId)
        .order('created_at', { ascending: true })
        .limit(1)
      if (raced && raced.length > 0) {
        return { conversation: raced[0], created: false }
      }
    }
    console.error('Error creating conversation:', createError)
    return null
  }

  return { conversation: newConv, created: true }
}
