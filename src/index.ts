import { config } from "./config.js";
import { createBot } from "./bot/bot.js";

if (!config.botToken) {
  console.error("BOT_TOKEN is not set. Copy .env.example to .env and fill it in.");
  process.exit(1);
}

const bot = createBot();

bot.catch((err) => {
  console.error("Bot error:", err);
});

process.once("SIGINT", () => bot.stop());
process.once("SIGTERM", () => bot.stop());

console.log("AutoZoneX bot starting (long polling)...");
bot.start();
