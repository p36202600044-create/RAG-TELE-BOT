/**
 * Telegram Bot API client for Cloudflare Workers
 */

import { TelegramInlineKeyboardMarkup } from "./types";

/**
 * Split a long HTML message into Telegram-safe chunks (<= maxLen chars) along
 * newline boundaries so no motif/product data is ever truncated or dropped.
 */
export function splitTelegramMessage(text: string, maxLen: number = 3850): string[] {
  const source = String(text || "");
  if (source.length <= maxLen) return [source];

  const lines = source.split("\n");
  const chunks: string[] = [];
  let current = "";

  for (const line of lines) {
    if (line.length > maxLen) {
      if (current) {
        chunks.push(current);
        current = "";
      }
      for (let i = 0; i < line.length; i += maxLen) {
        chunks.push(line.slice(i, i + maxLen));
      }
      continue;
    }

    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length > maxLen) {
      if (current) chunks.push(current);
      current = line;
    } else {
      current = candidate;
    }
  }

  if (current) chunks.push(current);
  return chunks.length > 0 ? chunks : [""];
}

export class TelegramBot {
  private token: string;
  private baseUrl: string;

  constructor(token: string) {
    this.token = token;
    this.baseUrl = `https://api.telegram.org/bot${token}`;
  }

  /**
   * Send text message to Telegram chat
   */
  async sendMessage(
    chatId: number | string,
    text: string,
    options: {
      parse_mode?: "HTML" | "Markdown" | "MarkdownV2";
      reply_to_message_id?: number;
      disable_web_page_preview?: boolean;
      reply_markup?: TelegramInlineKeyboardMarkup;
    } = {}
  ): Promise<any> {
    const url = `${this.baseUrl}/sendMessage`;
    const payload: Record<string, any> = {
      chat_id: chatId,
      text: text,
      // An explicit `parse_mode: undefined` (the plain-text retry below) must stay plain.
      parse_mode: "parse_mode" in options ? options.parse_mode : "HTML",
      reply_to_message_id: options.reply_to_message_id,
      disable_web_page_preview: options.disable_web_page_preview ?? false,
    };
    if (options.reply_markup) {
      payload.reply_markup = options.reply_markup;
    }

    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const data: any = await res.json();
      if (!data.ok) {
        // Fallback without parse_mode if formatting had errors
        if (options.parse_mode) {
          return this.sendMessage(chatId, text, {
            ...options,
            parse_mode: undefined,
          });
        }
        console.error("Telegram sendMessage error:", data);
      }
      return data;
    } catch (err) {
      console.error("Telegram network error:", err);
      return null;
    }
  }

  /**
   * Send arbitrarily long HTML text across multiple sequential Telegram messages
   * without dropping content. Inline keyboard markup is attached to the final chunk.
   */
  async sendLongMessage(
    chatId: number | string,
    text: string,
    options: {
      parse_mode?: "HTML" | "Markdown" | "MarkdownV2";
      reply_to_message_id?: number;
      disable_web_page_preview?: boolean;
      reply_markup?: TelegramInlineKeyboardMarkup;
    } = {}
  ): Promise<any[]> {
    const chunks = splitTelegramMessage(text, 3850);
    const results: any[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      const res = await this.sendMessage(chatId, chunks[i], {
        ...options,
        reply_to_message_id: i === 0 ? options.reply_to_message_id : undefined,
        reply_markup: isLast ? options.reply_markup : undefined,
      });
      results.push(res);
    }
    return results;
  }

  /**
   * Send photo to Telegram chat with caption
   */
  async sendPhoto(
    chatId: number | string,
    photoUrl: string,
    caption?: string,
    options: {
      parse_mode?: "HTML" | "Markdown";
      reply_to_message_id?: number;
      reply_markup?: TelegramInlineKeyboardMarkup;
    } = {}
  ): Promise<any> {
    const url = `${this.baseUrl}/sendPhoto`;
    const payload: Record<string, any> = {
      chat_id: chatId,
      photo: photoUrl,
      caption: caption ? caption.slice(0, 1024) : undefined,
      parse_mode: options.parse_mode ?? "HTML",
      reply_to_message_id: options.reply_to_message_id,
    };
    if (options.reply_markup) {
      payload.reply_markup = options.reply_markup;
    }

    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data: any = await res.json();
      if (!data.ok) {
        console.warn("sendPhoto failed, falling back to sendMessage with image link:", data);
        const fallbackText = caption
          ? `${caption}\n\n<a href="${photoUrl}">Lihat foto produk</a>`
          : `<a href="${photoUrl}">Lihat foto produk</a>`;
        return this.sendMessage(chatId, fallbackText, {
          parse_mode: "HTML",
          reply_markup: options.reply_markup,
        });
      }
      return data;
    } catch (err) {
      console.error("Telegram sendPhoto error:", err);
      return null;
    }
  }

  /**
   * Edit an existing text message in-place (used for inline keyboard interactions)
   */
  async editMessageText(
    chatId: number | string,
    messageId: number,
    text: string,
    options: {
      parse_mode?: "HTML" | "Markdown" | "MarkdownV2";
      disable_web_page_preview?: boolean;
      reply_markup?: TelegramInlineKeyboardMarkup;
    } = {}
  ): Promise<any> {
    const url = `${this.baseUrl}/editMessageText`;
    const payload: Record<string, any> = {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: options.parse_mode ?? "HTML",
      disable_web_page_preview: options.disable_web_page_preview ?? false,
    };
    if (options.reply_markup) {
      payload.reply_markup = options.reply_markup;
    }

    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data: any = await res.json();
      if (!data.ok && !String(data.description || "").includes("message is not modified")) {
        console.warn("Telegram editMessageText warning:", data);
      }
      return data;
    } catch (err) {
      console.error("Telegram editMessageText error:", err);
      return null;
    }
  }

  /**
   * Edit caption of a photo message in-place
   */
  async editMessageCaption(
    chatId: number | string,
    messageId: number,
    caption: string,
    options: {
      parse_mode?: "HTML" | "Markdown";
      reply_markup?: TelegramInlineKeyboardMarkup;
    } = {}
  ): Promise<any> {
    const url = `${this.baseUrl}/editMessageCaption`;
    const payload: Record<string, any> = {
      chat_id: chatId,
      message_id: messageId,
      caption: caption.slice(0, 1024),
      parse_mode: options.parse_mode ?? "HTML",
    };
    if (options.reply_markup) {
      payload.reply_markup = options.reply_markup;
    }

    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data: any = await res.json();
      if (!data.ok && !String(data.description || "").includes("message is not modified")) {
        console.warn("Telegram editMessageCaption warning:", data);
      }
      return data;
    } catch (err) {
      console.error("Telegram editMessageCaption error:", err);
      return null;
    }
  }

  /**
   * Acknowledge an inline button callback query to dismiss Telegram's loading spinner
   */
  async answerCallbackQuery(
    callbackQueryId: string,
    text?: string,
    showAlert: boolean = false
  ): Promise<any> {
    const url = `${this.baseUrl}/answerCallbackQuery`;
    const payload: Record<string, any> = {
      callback_query_id: callbackQueryId,
      show_alert: showAlert,
    };
    if (text) {
      payload.text = text.slice(0, 200);
    }

    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      return res.json();
    } catch (err) {
      console.error("Telegram answerCallbackQuery error:", err);
      return null;
    }
  }

  /**
   * Delete a message (used to wipe admin invite codes from the chat history)
   */
  async deleteMessage(chatId: number | string, messageId: number): Promise<void> {
    try {
      await fetch(`${this.baseUrl}/deleteMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, message_id: messageId }),
      });
    } catch (err) {
      console.warn("Telegram deleteMessage error:", err);
    }
  }

  /**
   * Send typing indicator
   */
  async sendChatAction(chatId: number | string, action: string = "typing"): Promise<void> {
    try {
      await fetch(`${this.baseUrl}/sendChatAction`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, action }),
      });
    } catch (err) {
      // Ignore chat action failures
    }
  }

  /**
   * Set webhook for Cloudflare Worker
   */
  async setWebhook(webhookUrl: string, secretToken?: string): Promise<any> {
    const payload: any = {
      url: webhookUrl,
      allowed_updates: ["message", "edited_message", "callback_query"],
    };
    if (secretToken) {
      payload.secret_token = secretToken;
    }

    const res = await fetch(`${this.baseUrl}/setWebhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return res.json();
  }

  /**
   * Resolve a file_id into a downloadable URL. Telegram file paths expire after
   * about an hour, so this is called per request instead of being stored.
   */
  async getFileUrl(fileId: string): Promise<string | null> {
    try {
      const res = await fetch(`${this.baseUrl}/getFile?file_id=${encodeURIComponent(fileId)}`);
      const data: any = await res.json();
      const path = data?.ok ? data.result?.file_path : "";
      if (!path) return null;
      return `https://api.telegram.org/file/bot${this.token}/${path}`;
    } catch (err) {
      console.error("Telegram getFile error:", err);
      return null;
    }
  }

  /**
   * Get current webhook info
   */
  async getWebhookInfo(): Promise<any> {
    const res = await fetch(`${this.baseUrl}/getWebhookInfo`);
    return res.json();
  }
}
