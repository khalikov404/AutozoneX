import { Bot } from "grammy";
import { config } from "../config.js";
import { searchWikiCar, type WikiCarResult } from "../lookup/wikipedia.js";

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function formatCaption(result: WikiCarResult): string {
  const lines: string[] = [];
  lines.push(`🚗 <b>${escapeHtml(result.title)}</b>`);
  if (result.summary) lines.push(escapeHtml(result.summary));

  const facts: string[] = [];
  if (result.engine) facts.push(`⚙️ <b>Двигатель:</b> ${escapeHtml(result.engine)}`);
  if (result.power) facts.push(`🐎 <b>Мощность:</b> ${escapeHtml(result.power)}`);
  if (result.production) facts.push(`📅 <b>Производство:</b> ${escapeHtml(result.production)}`);
  if (result.assembly) facts.push(`🏭 <b>Сборка:</b> ${escapeHtml(result.assembly)}`);
  if (facts.length > 0) {
    lines.push("");
    lines.push(...facts);
  }

  lines.push("");
  lines.push(`<i>Источник: <a href="${result.url}">Wikipedia</a></i>`);
  return lines.join("\n");
}

const WELCOME = [
  "🚗 <b>AutoZoneX</b>",
  "",
  "Напишите любой автомобиль — марку, модель, что угодно (например: <i>Ferrari F8</i>, <i>BMW M4</i>, <i>Toyota Corolla</i>) — пришлю фото и информацию.",
].join("\n");

/**
 * Sends photos one at a time (not as a single album) so one broken link can't take the rest down
 * with it — Telegram media groups are all-or-nothing, individual sends aren't.
 */
async function sendPhotos(ctx: any, photos: string[]): Promise<void> {
  for (const url of photos) {
    try {
      await ctx.replyWithPhoto(url);
    } catch (err) {
      console.error(`Failed to send photo ${url}, skipping it:`, err instanceof Error ? err.message : err);
    }
  }
}

export function createBot(): Bot {
  const bot = new Bot(config.botToken);

  bot.command("start", async (ctx) => {
    await ctx.reply(WELCOME, { parse_mode: "HTML" });
  });

  bot.on("message:text", async (ctx) => {
    const text = ctx.message.text.trim();
    if (!text) return;

    try {
      await ctx.replyWithChatAction("typing").catch(() => {});
      const result = await searchWikiCar(text);

      if (!result) {
        await ctx.reply("Не нашёл 🤔 Попробуйте написать точнее — марку и модель, например «BMW M4».");
        return;
      }

      const photos = result.photos.length > 0 ? result.photos : [result.imageUrl].filter((p): p is string => !!p);
      await sendPhotos(ctx, photos);
      await ctx.reply(formatCaption(result), { parse_mode: "HTML", link_preview_options: { is_disabled: true } });
    } catch (err) {
      console.error("Unexpected error handling message:", err);
      await ctx.reply("Что-то пошло не так, попробуйте ещё раз.").catch(() => {});
    }
  });

  return bot;
}
