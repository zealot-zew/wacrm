import { supabaseAdmin } from '@/lib/supabase/admin'
import { currentTenant } from '@/lib/tenant/context'
import { signEmbedToken } from '@/lib/embed/token'

/**
 * Push notifications for the embedded inbox.
 *
 * When a client writes in a chat that has an owner (a `phone_owner` row:
 * the ticket's demand agent for Parents, the nanny's supply owner for
 * Nanny), wacrm tells the gateway, which pushes the message to that
 * agent's phone through FCM. Chats nobody owns notify nobody. The owner is
 * the same row that decides which chats the agent can see, so an agent is
 * only ever notified about chats they can open.
 *
 * The call to the gateway is POST {GATEWAY_URL}/api/waba-chat/notify with
 * `{ account, token }`: an HS256 token signed with this tenant's embed
 * secret, claims checked by the gateway (upc-gateway src/types/wabaChat.ts).
 * Without GATEWAY_URL nothing is sent.
 */

const TOKEN_TTL_SECONDS = 60
const GATEWAY_TIMEOUT_MS = 5000
const PREVIEW_MAX_CHARS = 200
const NAME_MAX_CHARS = 120

export interface InboundChatMessage {
  /** Account the chat belongs to (owners are stored per account). */
  accountId: string
  conversationId: string
  /** contacts.phone_normalized: digits with country code. Empty for a BSUID-only contact, which nobody owns. */
  phone: string
  contactName: string | null
  /** Meta's message type: text, image, video, audio, document, sticker, location, … */
  type: string
  /** What the webhook stored as content_text: the text, caption, filename, … */
  text: string | null
  /** Meta sets this on an audio message recorded as a voice note. */
  voice?: boolean
}

/** Cuts by characters, not UTF-16 units, so an emoji is never split. */
function truncate(value: string, max: number): string {
  const chars = Array.from(value.trim())
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('')
}

/**
 * The notification body, written the way WhatsApp shows a message in a
 * notification: the text itself, or an icon and the caption / a label for
 * media.
 */
export function chatMessagePreview(type: string, text: string | null, voice = false): string {
  const caption = text?.trim() || ''
  const media = (icon: string, label: string) => `${icon} ${caption || label}`
  switch (type) {
    case 'image':
      return media('📷', 'Photo')
    case 'video':
      return media('🎥', 'Video')
    case 'document':
      return media('📄', 'Document')
    case 'audio':
      return voice ? '🎤 Voice message' : '🎵 Audio'
    case 'sticker':
      return '💟 Sticker'
    case 'location':
      return '📍 Location'
    case 'contacts':
      return '👤 Contact'
    default:
      return caption || 'New message'
  }
}

/**
 * Sends one client message to the gateway for the chat owner's phone.
 * Never throws: a missing owner, a slow or failing gateway only means no
 * push, never a lost message. Runs in the tenant context of the webhook.
 */
export async function notifyChatOwner(message: InboundChatMessage): Promise<void> {
  const gatewayUrl = process.env.GATEWAY_URL
  if (!gatewayUrl || !message.phone) return

  try {
    const tenant = currentTenant()
    const secret = tenant.embedSecret || process.env.EMBED_SHARED_SECRET
    if (!secret) return

    const { data: owner, error } = await supabaseAdmin()
      .from('phone_owner')
      .select('agent_email')
      .eq('account_id', message.accountId)
      .eq('phone', message.phone)
      .maybeSingle()
    if (error) {
      console.error('[embed/notify] owner lookup failed:', error.message)
      return
    }
    if (!owner?.agent_email) return

    const token = signEmbedToken(
      {
        tenant: tenant.id,
        agentEmail: owner.agent_email,
        phone: message.phone,
        conversationId: message.conversationId,
        contactName: truncate(message.contactName?.trim() || `+${message.phone}`, NAME_MAX_CHARS),
        preview: truncate(chatMessagePreview(message.type, message.text, message.voice), PREVIEW_MAX_CHARS),
        exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS,
      },
      secret
    )
    const res = await fetch(`${gatewayUrl}/api/waba-chat/notify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: tenant.id, token }),
      signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
      cache: 'no-store',
    })
    if (!res.ok) console.error('[embed/notify] gateway answered', res.status)
  } catch (err) {
    console.error('[embed/notify] failed:', err instanceof Error ? err.message : err)
  }
}
