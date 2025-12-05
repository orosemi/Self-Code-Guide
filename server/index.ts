import { spawn } from "child_process";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const botPath = path.join(__dirname, "..", "bot.cjs");

console.log("Starting Discord Bot...");

const bot = spawn("node", [botPath], {
  stdio: "inherit",
  env: process.env,
  cwd: path.join(__dirname, ".."),
});

bot.on("error", (err) => {
  console.error("Failed to start bot:", err);
  process.exit(1);
});

bot.on("exit", (code) => {
  console.log(`Bot process exited with code ${code}`);
  process.exit(code || 0);
});

process.on("SIGINT", () => {
  bot.kill("SIGINT");
});

process.on("SIGTERM", () => {
  bot.kill("SIGTERM");
});
