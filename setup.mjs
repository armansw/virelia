#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';

const rl = createInterface({ input: process.stdin, output: process.stdout });

async function ask(question, fallback = '') {
  const hint = fallback ? ` [${fallback}]` : '';
  const ans = (await rl.question(`${question}${hint}: `)).trim();
  return ans || fallback;
}

try {
  console.log('\nVirelia Interactive Setup\n');
  const envPath = resolve(process.cwd(), '.env');
  if (existsSync(envPath)) {
    const overwrite = (await ask('.env already exists. Overwrite? (y/N)', 'N')).toLowerCase();
    if (overwrite !== 'y' && overwrite !== 'yes') {
      console.log('Keeping existing .env.');
      process.exit(0);
    }
  }

  const mode = (await ask('Mode: (1) Standalone Web/PWA [recommended], (2) Telegram Bot + Mini App', '1')).trim();
  const port = await ask('Web server port', '8788');
  const host = await ask('Bind host (127.0.0.1 for local/reverse-proxy, 0.0.0.0 for LAN/Docker)', '127.0.0.1');
  const vaultSecret = randomBytes(32).toString('hex');

  const lines = [
    `WEBAPP_HOST=${host}`,
    `WEBAPP_PORT=${port}`,
    `HUB_VAULT_SECRET=${vaultSecret}`,
    `AGENT_HUB_DIR=${resolve(process.cwd(), 'data')}`,
  ];

  if (mode === '2') {
    const botToken = await ask('Telegram Bot Token (from @BotFather)');
    const botUsername = await ask('Telegram Bot Username (without @)');
    const adminId = await ask('Your Telegram Numeric User ID');
    const webappUrl = await ask('Public HTTPS URL for Mini App', `http://127.0.0.1:${port}`);
    lines.push(
      `TELEGRAM_BOT_TOKEN=${botToken}`,
      `TELEGRAM_BOT_USERNAME=${botUsername}`,
      `TELEGRAM_ALLOWED_USER_ID=${adminId}`,
      `WEBAPP_URL=${webappUrl}`,
    );
  } else {
    const defaultPass = randomBytes(9).toString('base64url');
    const password = await ask('Admin passphrase for Web/PWA sign-in', defaultPass);
    lines.push(
      `VIRELIA_ADMIN_PASSWORD=${password}`,
      `WEBAPP_URL=http://127.0.0.1:${port}`,
    );
  }

  writeFileSync(envPath, `${lines.join('\n')}\n`, { mode: 0o600 });
  console.log(`\nSaved ${envPath} (chmod 600).`);
  console.log('Start Virelia with: node --env-file=.env telegram-bot.mjs\n');
} finally {
  rl.close();
}
