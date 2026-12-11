import type { ConversationDto } from '@docchat/shared';
import { api, type ApiError } from './api';

/**
 * Starts a chat and returns the page to open. A question and a document
 * list ride along in the URL; the chat page asks the question once.
 */
export async function startChat(
  options: { question?: string; documentIds?: string[] } = {},
): Promise<{ ok: true; href: string } | ApiError> {
  const res = await api<{ conversation: ConversationDto }>('/conversations', {
    method: 'POST',
    body: {},
  });
  if (!res.ok) return res;
  const params = new URLSearchParams();
  if (options.question) params.set('ask', options.question);
  if (options.documentIds?.length) params.set('docs', options.documentIds.join(','));
  const query = params.toString();
  return { ok: true, href: `/chat/${res.data.conversation.id}${query ? `?${query}` : ''}` };
}
