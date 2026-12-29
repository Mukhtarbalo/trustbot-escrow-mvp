import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { generateText, stepCountIs, type UserModelMessage } from 'ai';
import type { CardMessagePayload } from '../bot/cards.js';
import { loadEscrowUsers } from '../bot/handlers.js';
import type { EnvConfig } from '../config.js';
import type { EscrowStore } from '../db/store.js';
import { buildSystemPrompt } from './systemPrompt.js';
import { createEscrowTools, type ToolTurnContext } from './tools.js';

export interface ChatMessageEntry {
  senderId: number;
  senderLabel: string;
  text: string;
  timestamp: Date;
}

export interface OrchestratorResult {
  replyText: string;
  cardPayload?: CardMessagePayload;
  cardEscrowId?: string;
}

export interface EscrowOrchestrator {
  recordMessage(
    chatId: number,
    entry: { senderId: number; senderLabel: string; text: string },
  ): void;
  getRecentMessages(chatId: number, limit?: number): ChatMessageEntry[];
  clearChatHistory(chatId: number): void;
  processTextMessage(params: {
    chatId: number;
    senderId: number;
    senderLabel: string;
    text: string;
  }): Promise<OrchestratorResult>;
  processDisputePhoto(params: {
    chatId: number;
    senderId: number;
    senderLabel: string;
    caption?: string;
    imageBuffer: Buffer;
    mimeType: string;
    evidenceUrl: string;
  }): Promise<OrchestratorResult>;
}

const MAX_WINDOW_SIZE = 20;

export function createOrchestrator(deps: {
  store: EscrowStore;
  config: EnvConfig;
}): EscrowOrchestrator {
  const { store, config } = deps;
  const google = createGoogleGenerativeAI({
    apiKey: config.GOOGLE_GENERATIVE_AI_API_KEY,
  });
  const model = google('gemini-2.5-flash');

  // Sliding-window memory: last 20 messages per Telegram group chat
  const chatWindows = new Map<number, ChatMessageEntry[]>();

  function recordMessage(
    chatId: number,
    entry: { senderId: number; senderLabel: string; text: string },
  ): void {
    const history = chatWindows.get(chatId) ?? [];
    history.push({
      senderId: entry.senderId,
      senderLabel: entry.senderLabel,
      text: entry.text,
      timestamp: new Date(),
    });
    if (history.length > MAX_WINDOW_SIZE) {
      history.splice(0, history.length - MAX_WINDOW_SIZE);
    }
    chatWindows.set(chatId, history);
  }

  function getRecentMessages(
    chatId: number,
    limit = MAX_WINDOW_SIZE,
  ): ChatMessageEntry[] {
    const history = chatWindows.get(chatId) ?? [];
    return history.slice(-limit);
  }

  function clearChatHistory(chatId: number): void {
    chatWindows.delete(chatId);
  }

  function formatTranscript(entries: ChatMessageEntry[]): string {
    if (entries.length === 0) return '(No prior messages)';
    return entries
      .map(
        (m) =>
          `[${m.timestamp.toISOString().slice(11, 19)}] ${m.senderLabel}: ${m.text}`,
      )
      .join('\n');
  }

  async function processTextMessage(params: {
    chatId: number;
    senderId: number;
    senderLabel: string;
    text: string;
  }): Promise<OrchestratorResult> {
    try {
      const escrow = await store.getActiveEscrowByChat(params.chatId);
      const [dispute, users] = escrow
        ? await Promise.all([
            store.getActiveDispute(escrow.id),
            loadEscrowUsers(store, escrow),
          ])
        : [null, { buyer: null, seller: null }];

      const system = buildSystemPrompt({
        escrow,
        dispute,
        buyer: users.buyer,
        seller: users.seller,
      });

      const turnCtx: ToolTurnContext = {
        chatId: params.chatId,
        actorId: params.senderId,
        store,
        config,
      };
      const tools = createEscrowTools(turnCtx);

      const recent = getRecentMessages(params.chatId, 20);
      const transcript = formatTranscript(recent);

      const userPrompt = [
        'Recent group chat transcript (last up to 20 messages):',
        transcript,
        '',
        `Latest message from ${params.senderLabel} (telegram_user_id=${params.senderId}):`,
        params.text,
        '',
        'Decide whether an escrow tool should be called or a concise neutral reply is helpful. If the chat is purely casual banter unrelated to an escrow deal, shipping, payment, or dispute, reply with exactly: NO_REPLY',
      ].join('\n');

      const result = await generateText({
        model,
        system,
        messages: [{ role: 'user', content: userPrompt }],
        tools,
        stopWhen: stepCountIs(5),
        timeout: 25_000,
      });

      const rawText = result.text.trim();
      const replyText =
        rawText === 'NO_REPLY' || rawText === ''
          ? ''
          : rawText;

      return {
        replyText,
        cardPayload: turnCtx.capturedCard,
        cardEscrowId: turnCtx.capturedEscrowId,
      };
    } catch (err) {
      console.error('[orchestrator] processTextMessage failed:', err);
      return {
        replyText: '',
      };
    }
  }

  async function processDisputePhoto(params: {
    chatId: number;
    senderId: number;
    senderLabel: string;
    caption?: string;
    imageBuffer: Buffer;
    mimeType: string;
    evidenceUrl: string;
  }): Promise<OrchestratorResult> {
    try {
      const escrow = await store.getActiveEscrowByChat(params.chatId);
      if (!escrow) {
        return { replyText: '' };
      }

      const [dispute, users] = await Promise.all([
        store.getActiveDispute(escrow.id),
        loadEscrowUsers(store, escrow),
      ]);

      const system = buildSystemPrompt({
        escrow,
        dispute,
        buyer: users.buyer,
        seller: users.seller,
      });

      const turnCtx: ToolTurnContext = {
        chatId: params.chatId,
        actorId: params.senderId,
        evidenceUrls: [params.evidenceUrl],
        store,
        config,
      };
      const tools = createEscrowTools(turnCtx);

      // Last 15 chat messages as requested for multimodal dispute mediation
      const recent15 = getRecentMessages(params.chatId, 15);
      const conditionsText =
        escrow.agreedConditions.length > 0
          ? escrow.agreedConditions.map((c, i) => `${i + 1}. ${c}`).join('\n')
          : 'No explicit conditions recorded.';

      const userMessage: UserModelMessage = {
        role: 'user',
        content: [
          {
            type: 'text',
            text: [
              `Multimodal Dispute Evidence submitted by ${params.senderLabel} (telegram_user_id=${params.senderId}).`,
              `Photo Caption: ${params.caption?.trim() || '(no caption provided)'}`,
              '',
              'Agreed Escrow Conditions:',
              conditionsText,
              '',
              'Last 15 Chat Messages:',
              formatTranscript(recent15),
              '',
              'Inspect the attached photo carefully against the agreed conditions and recent chat messages, then call `propose_dispute_resolution` with a fair, neutral verdict, refund_percent, and concise 2-3 sentence reasoning.',
            ].join('\n'),
          },
          {
            type: 'image',
            image: params.imageBuffer,
            mediaType: params.mimeType,
          },
        ],
      };

      const result = await generateText({
        model,
        system,
        messages: [userMessage],
        tools,
        stopWhen: stepCountIs(2),
        prepareStep: ({ stepNumber }) =>
          stepNumber === 0
            ? {
                toolChoice: {
                  type: 'tool',
                  toolName: 'propose_dispute_resolution',
                },
              }
            : { toolChoice: 'none' },
        timeout: 30_000,
      });

      return {
        replyText: turnCtx.capturedCard ? '' : result.text.trim(),
        cardPayload: turnCtx.capturedCard,
        cardEscrowId: turnCtx.capturedEscrowId,
      };
    } catch (err) {
      console.error('[orchestrator] processDisputePhoto failed:', err);
      return {
        replyText:
          '⚠️ Unable to evaluate the photo right now. Please try sending the evidence again.',
      };
    }
  }

  return {
    recordMessage,
    getRecentMessages,
    clearChatHistory,
    processTextMessage,
    processDisputePhoto,
  };
}
