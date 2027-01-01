#!/usr/bin/env node

/**
 * TAS CLI - Telegram as Storage
 * Main command-line interface
 */

import { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import inquirer from 'inquirer';
import { TelegramClient } from './telegram/client.js';
import { TelegramPool, MULTI_BOT_WARNING } from './telegram/pool.js';
import { Encryptor } from './crypto/encryption.js';
import { Compressor } from './utils/compression.js';
import { FileIndex } from './db/index.js';
import { processFile, retrieveFile } from './index.js';
import { backupRemoteManifest, downloadRemoteManifest } from './manifest.js';
import { printBanner, LOGO, TAGLINE, VERSION } from './utils/branding.js';
import {
    getPassword,
    verifyPassword,
    loadConfig,
    requireConfig,
    getAndVerifyPassword,
    resolveConfig,
    getBotEntries,
    encryptBotToken,
    saveConfig,
    readPrivatePasswordFile
} from './utils/cli-helpers.js';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { HOSTED_BOT_API_DOWNLOAD_LIMIT } from './utils/chunk-readability.js';
import { clearPendingUploads, resumePendingUploads } from './uploads/resume.js';
import { normalizeLogicalPath, resolveLogicalPath } from './utils/logical-path.js';
import { fromIndexTime, keepsHistory, parseMoment, recordsUnder, toIndexTime } from './utils/history.js';
import { acquireSyncLock, readSyncLock } from './sync/process-lock.js';

const DATA_DIR = process.env.TAS_DATA_DIR || path.join(os.homedir(), '.tas');

function normalizeBotId(value) {
    return String(value || 'bot')
        .toLowerCase()
        .replace(/^@/, '')
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 32) || 'bot';
}

function warnIfMultiBot(config) {
    if ((config.bots || []).filter(bot => bot.enabled !== false).length > 1) {
        console.log(chalk.yellow(`⚠ ${MULTI_BOT_WARNING}\n`));
    }
}

function migrateConfigToV3(rawConfig, password) {
    const bots = getBotEntries(rawConfig).map(bot => ({
        id: bot.id,
        encryptedBotToken: bot.encryptedBotToken || encryptBotToken(bot.botToken, password),
        chatId: bot.chatId,
        username: bot.username,
        ...(bot.customApiUrl ? { customApiUrl: bot.customApiUrl } : {}),
        enabled: bot.enabled !== false,
        createdAt: bot.createdAt || new Date().toISOString()
    }));
    const migrated = { ...rawConfig, bots, configVersion: 3 };
    delete migrated.botToken;
    delete migrated.encryptedBotToken;
    delete migrated.chatId;
    return migrated;
}

function normalizeBotApiUrl(value) {
    let url;
    try {
        url = new URL(value);
    } catch {
        throw new Error('Bot API URL must be a complete http:// or https:// URL');
    }
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) {
        throw new Error('Bot API URL must be a plain http:// or https:// server URL');
    }
    url.pathname = url.pathname.replace(/\/+$/, '');
    return url.toString().replace(/\/$/, '');
}

// Global error handlers — prevent silent crashes
process.on('unhandledRejection', (reason) => {
    console.error(chalk.red('\n✗ Unhandled error:'), reason?.message || reason);
    process.exit(1);
});

process.on('uncaughtException', (err) => {
    console.error(chalk.red('\n✗ Fatal error:'), err.message);
    process.exit(1);
});

const program = new Command();

program
    .name('tas')
    .description(chalk.cyan('📦 TAS') + chalk.dim(' - Experimental encrypted storage over Telegram'))
    .version(VERSION)
    .hook('preAction', (thisCommand) => {
        // Show banner for main commands
        if (['init', 'status'].includes(thisCommand.args[0])) {
            printBanner();
        }
    });

// ============== INIT COMMAND ==============
program
    .command('init')
    .description('Initialize TAS and connect to Telegram')
    .option('--token <token>', 'Telegram bot token (non-interactive / CI mode)')
    .option('--chat <chatId>', 'Telegram chat ID (non-interactive / CI mode)')
    .option('--api-url <url>', 'Trusted local Bot API server URL')
    .option('-p, --password <password>', 'Encryption password (non-interactive / CI mode, or TAS_PASSWORD env)')
    .action(async (options) => {
        console.log(chalk.cyan('\n🚀 Initializing Telegram as Storage...\n'));

        // Ensure data directory exists
        if (!fs.existsSync(DATA_DIR)) {
            fs.mkdirSync(DATA_DIR, { recursive: true });
        }

        const envPassword = process.env.TAS_PASSWORD;
        let token = options.token;
        let password = options.password || envPassword;
        let presetChatId = options.chat;
        let customApiUrl = options.apiUrl ? normalizeBotApiUrl(options.apiUrl) : null;

        const nonInteractive = Boolean(token && presetChatId && password);

        // A second init starts a new config with one bot. Files owned by the
        // other bots stop being readable, so keep the old config and say so.
        const previousConfigPath = path.join(DATA_DIR, 'config.json');
        const replacesConfig = fs.existsSync(previousConfigPath);
        if (replacesConfig && !nonInteractive) {
            console.log(chalk.yellow('⚠ TAS is already set up here. Running init again replaces the whole config, including every bot in the pool.'));
            console.log(chalk.dim('   Connection problem? Run `tas doctor`. New token for the same bot? Run `tas bot set-token`.\n'));
            const { replace } = await inquirer.prompt([{
                type: 'confirm',
                name: 'replace',
                message: 'Replace the current config?',
                default: false
            }]);
            if (!replace) return;
        }

        if (!nonInteractive) {
            // Get bot token
            console.log(chalk.yellow('📱 First, create a Telegram bot:'));
            console.log(chalk.dim('   1. Open Telegram and message @BotFather'));
            console.log(chalk.dim('   2. Send /newbot and follow the prompts'));
            console.log(chalk.dim('   3. Copy the bot token\n'));
            console.log(chalk.dim('   Tip: `tas init --token <token> --chat <id> --password <pw>` skips all prompts (CI/Docker).\n'));

            if (!token) {
                const answer = await inquirer.prompt([
                    {
                        type: 'password',
                        name: 'token',
                        message: 'Enter your Telegram bot token:',
                        mask: '*',
                        validate: (input) => input.includes(':') || 'Invalid token format (should contain :)'
                    }
                ]);
                token = answer.token;
            }

            // Get encryption password
            if (!password) {
                const answer = await inquirer.prompt([
                    {
                        type: 'password',
                        name: 'password',
                        message: 'Set your encryption password (used for all files):',
                        mask: '*',
                        validate: (input) => input.length >= 8 || 'Password must be at least 8 characters'
                    }
                ]);
                password = answer.password;

                const { confirmPassword } = await inquirer.prompt([
                    {
                        type: 'password',
                        name: 'confirmPassword',
                        message: 'Confirm password:',
                        mask: '*',
                        validate: (input) => input === password || 'Passwords do not match'
                    }
                ]);
            }
        }

        if (!token || !token.includes(':')) {
            console.error(chalk.red('✗ Invalid bot token (should contain :)'));
            process.exit(1);
        }
        if (!password || password.length < 8) {
            console.error(chalk.red('✗ Password must be at least 8 characters'));
            process.exit(1);
        }

        // Initialize encryption
        const encryptor = new Encryptor(password);

        // Initialize Telegram
        const spinner = ora('Connecting to Telegram...').start();
        const client = new TelegramClient(DATA_DIR);

        try {
            const botInfo = await client.initialize(token, customApiUrl);
            spinner.succeed(`Connected as @${botInfo.username}`);

            let userInfo;
            if (presetChatId) {
                // Non-interactive: trust the provided chat ID (CI/Docker)
                client.setChatId(presetChatId);
                userInfo = { chatId: presetChatId, username: undefined, firstName: 'ci-user' };
                spinner.succeed(`Using chat ID ${presetChatId} (non-interactive)`);
            } else {
                // Wait for user to message the bot
                console.log(chalk.yellow(`\n📩 Now message your bot @${botInfo.username} on Telegram`));
                console.log(chalk.dim('   (Just send any message to link your account)\n'));

                spinner.start('Waiting for your message...');
                userInfo = await client.waitForChatId(120000);
                spinner.succeed(`Linked to ${userInfo.firstName} (@${userInfo.username})`);
            }

            // Save config (bot token encrypted with user's password)
            const encryptedToken = encryptor.encrypt(Buffer.from(token, 'utf-8')).toString('base64');
            let keepHistory = true;
            if (replacesConfig) {
                try { keepHistory = keepsHistory(loadConfig(DATA_DIR)); } catch { /* unreadable old config */ }
                const backupPath = `${previousConfigPath}.backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
                fs.copyFileSync(previousConfigPath, backupPath);
                fs.chmodSync(backupPath, 0o600);
                console.log(chalk.dim(`  Previous config kept at ${backupPath}`));
            }
            saveConfig(DATA_DIR, {
                bots: [{
                    id: 'primary',
                    encryptedBotToken: encryptedToken,
                    chatId: userInfo.chatId,
                    username: botInfo.username,
                    ...(customApiUrl ? { customApiUrl } : {}),
                    enabled: true,
                    createdAt: new Date().toISOString()
                }],
                passwordHash: encryptor.getPasswordHash(),
                username: userInfo.username,
                createdAt: new Date().toISOString(),
                configVersion: 3,
                // Someone who turned history off must not get it back by re-running init.
                ...(keepHistory ? {} : { history: false })
            });

            // Initialize database
            spinner.start('Initializing local index...');
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();
            spinner.succeed('Local index ready');

            // Send welcome message
            await client.bot.sendMessage(userInfo.chatId,
                '📦 *TAS - Telegram as Storage*\n\n' +
                '✅ Setup complete! This chat will store your encrypted files.\n\n' +
                '⚠️ Experimental: Telegram provides no TAS durability or account guarantee. Keep another backup.\n\n' +
                '_Do not delete messages in this chat._',
                { parse_mode: 'Markdown' }
            );

            console.log(chalk.yellow('\n⚠ TAS is experimental, Telegram provides no durability/account guarantee, and current Bot Developer Terms may restrict cloud-storage use. Keep an independent backup.'));
            console.log(chalk.cyan('\n🎉 TAS is ready! Use `tas push <file>` to upload files.\n'));

        } catch (err) {
            spinner.fail(`Telegram initialization failed: ${err.message}`);
            process.exit(1);
        }
    });

// ============== BOT POOL COMMANDS ==============
const botCmd = program
    .command('bot')
    .description('Manage the experimental multi-bot storage pool');

botCmd
    .command('list')
    .description('List configured bots without exposing their tokens')
    .action(() => {
        const config = requireConfig(DATA_DIR);
        const bots = getBotEntries(config);
        let db = null;
        try {
            db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();
        } catch { /* an empty vault may not have a database yet */ }

        console.log(chalk.cyan(`\n🤖 Telegram Bot Pool (${bots.length})\n`));
        for (const bot of bots) {
            const chunks = db ? db.countChunksByBot(bot.id) : 0;
            const pendingChunks = db ? db.countPendingChunksByBot(bot.id) : 0;
            const state = bot.enabled === false ? chalk.yellow('disabled') : chalk.green('enabled');
            const username = bot.username ? `@${String(bot.username).replace(/^@/, '')}` : 'username unknown';
            console.log(`  ${chalk.blue(bot.id.padEnd(16))} ${state}  ${username}  chat=${bot.chatId}  chunks=${chunks}  pending=${pendingChunks}`);
        }
        db?.close();
        console.log(chalk.dim('\nDisabled bots remain configured so TAS can read their existing chunks.\n'));
    });

botCmd
    .command('add')
    .description('Add a bot to the experimental storage pool')
    .option('--token <token>', 'Telegram bot token')
    .option('--chat <chatId>', 'Telegram storage chat ID')
    .option('--name <id>', 'Stable bot ID (letters, numbers, _ and -)')
    .option('-p, --password <password>', 'Vault password (or TAS_PASSWORD)')
    .option('--accept-risk', 'Acknowledge the multi-bot warning in non-interactive use')
    .action(async (options) => {
        const rawConfig = requireConfig(DATA_DIR);
        const password = await getAndVerifyPassword(options.password, DATA_DIR);

        console.log(chalk.yellow(`\n⚠ ${MULTI_BOT_WARNING}\n`));
        if (!options.acceptRisk) {
            if (!process.stdin.isTTY) {
                throw new Error('Non-interactive bot add requires --accept-risk');
            }
            const { accepted } = await inquirer.prompt([{
                type: 'confirm',
                name: 'accepted',
                message: 'I understand and still want to add another bot',
                default: false
            }]);
            if (!accepted) return;
        }

        let token = options.token;
        if (!token) {
            ({ token } = await inquirer.prompt([{
                type: 'password',
                name: 'token',
                message: 'Enter the additional Telegram bot token:',
                mask: '*',
                validate: input => input.includes(':') || 'Invalid token format (should contain :)'
            }]));
        }
        if (!token || !token.includes(':')) throw new Error('Invalid bot token (should contain :)');
        if (resolveConfig(rawConfig, password).bots.some(bot => bot.botToken === token)) {
            throw new Error('That bot token is already configured');
        }

        const client = new TelegramClient(DATA_DIR);
        const info = await client.initialize(token);
        let chatId = options.chat;
        if (!chatId) {
            console.log(chalk.yellow(`\n📩 Send any message to @${info.username} to select its storage chat.`));
            ({ chatId } = await client.waitForChatId(120000));
        }
        client.setChatId(chatId);

        const config = migrateConfigToV3(rawConfig, password);
        const baseId = normalizeBotId(options.name || info.username);
        let id = baseId;
        let suffix = 2;
        while (config.bots.some(bot => bot.id === id)) id = `${baseId.slice(0, 28)}-${suffix++}`;

        config.bots.push({
            id,
            encryptedBotToken: encryptBotToken(token, password),
            chatId,
            username: info.username,
            enabled: true,
            createdAt: new Date().toISOString()
        });
        config.multiBotRiskAcceptedAt = new Date().toISOString();
        saveConfig(DATA_DIR, config);

        await client.bot.sendMessage(chatId,
            '📦 *TAS storage bot added*\n\n' +
            '⚠️ Experimental. This does not guarantee quota, durability, ban avoidance, or Terms compliance. Keep another backup.\n\n' +
            '_Do not delete TAS chunk messages in this chat._',
            { parse_mode: 'Markdown' }
        );
        console.log(chalk.green(`\n✓ Added @${info.username} as bot ID "${id}"\n`));
    });

async function setBotEnabled(id, enabled, options) {
    const rawConfig = requireConfig(DATA_DIR);
    const password = await getAndVerifyPassword(options.password, DATA_DIR);
    const config = migrateConfigToV3(rawConfig, password);
    const bot = config.bots.find(entry => entry.id === id);
    if (!bot) throw new Error(`Unknown bot ID: ${id}`);
    if (!enabled && config.bots.filter(entry => entry.enabled !== false).length <= 1) {
        throw new Error('Cannot disable the last enabled bot');
    }
    bot.enabled = enabled;
    saveConfig(DATA_DIR, config);
    console.log(chalk.green(`✓ ${enabled ? 'Enabled' : 'Disabled'} bot "${id}"`));
    if (!enabled) console.log(chalk.dim('  Existing chunks remain readable through this bot.'));
}

botCmd
    .command('set-token [id]')
    .description('Replace the token of a configured bot after renewing it in @BotFather')
    .option('--token <token>', 'New Telegram bot token')
    .option('-p, --password <password>', 'Vault password (or TAS_PASSWORD)')
    .action(async (id = 'primary', options) => {
        const rawConfig = requireConfig(DATA_DIR);
        const password = await getAndVerifyPassword(options.password, DATA_DIR);
        const current = resolveConfig(rawConfig, password).bots.find(bot => bot.id === id);
        if (!current) throw new Error(`Unknown bot ID: ${id}. Run \`tas bot list\` to see the configured bots`);

        let token = options.token;
        if (!token) {
            ({ token } = await inquirer.prompt([{
                type: 'password',
                name: 'token',
                message: `Enter the new token for "${id}":`,
                mask: '*',
                validate: input => input.includes(':') || 'Invalid token format (should contain :)'
            }]));
        }
        token = token.trim();
        if (!token.includes(':')) throw new Error('Invalid token format (should contain :)');

        // The number before the colon is the bot's permanent Telegram ID. File
        // IDs only work for the bot that created them, so another bot's token
        // here would make this bot's stored files unreadable.
        if (token.split(':')[0] !== current.botToken.split(':')[0]) {
            throw new Error(
                `That token belongs to a different Telegram bot. "${id}" needs a token of the same bot, ` +
                'because only that bot can read its stored files. Use `tas bot add` to add another bot'
            );
        }

        const info = await new TelegramClient(DATA_DIR).initialize(token, current.customApiUrl || null);
        const config = migrateConfigToV3(rawConfig, password);
        const bot = config.bots.find(entry => entry.id === id);
        bot.encryptedBotToken = encryptBotToken(token, password);
        delete bot.botToken;
        bot.username = info.username;
        saveConfig(DATA_DIR, config);
        console.log(chalk.green(`✓ Saved the new token for "${id}" (@${info.username})`));
        console.log(chalk.dim('  Restart a running `tas sync` or `tas mount` so it uses the new token.'));
    });

botCmd
    .command('enable <id>')
    .description('Enable a configured bot for new uploads')
    .option('-p, --password <password>', 'Vault password (or TAS_PASSWORD)')
    .action((id, options) => setBotEnabled(id, true, options));

botCmd
    .command('disable <id>')
    .description('Stop routing new chunks to a bot but keep old chunks readable')
    .option('-p, --password <password>', 'Vault password (or TAS_PASSWORD)')
    .action((id, options) => setBotEnabled(id, false, options));

botCmd
    .command('remove <id>')
    .description('Remove an unused bot (refuses while indexed chunks depend on it)')
    .option('-p, --password <password>', 'Vault password (or TAS_PASSWORD)')
    .action(async (id, options) => {
        const rawConfig = requireConfig(DATA_DIR);
        const password = await getAndVerifyPassword(options.password, DATA_DIR);
        const config = migrateConfigToV3(rawConfig, password);
        const index = config.bots.findIndex(bot => bot.id === id);
        if (index < 0) throw new Error(`Unknown bot ID: ${id}`);
        if (config.bots.length === 1) throw new Error('Cannot remove the only configured bot');
        if (rawConfig.remoteManifest?.botId === id) {
            throw new Error(`Cannot remove "${id}": the current remote recovery manifest depends on it. Run \`tas index backup\` after enabling another bot first.`);
        }

        const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
        db.init();
        const chunkCount = db.countChunksByBot(id);
        const pendingChunkCount = db.countPendingChunksByBot(id);
        db.close();
        if (chunkCount > 0 || pendingChunkCount > 0) {
            throw new Error(
                `Cannot remove "${id}": ${chunkCount} indexed and ${pendingChunkCount} pending chunk(s) still depend on it. Disable it instead.`
            );
        }

        config.bots.splice(index, 1);
        if (!config.bots.some(bot => bot.enabled !== false)) config.bots[0].enabled = true;
        saveConfig(DATA_DIR, config);
        console.log(chalk.green(`✓ Removed unused bot "${id}"`));
    });

botCmd
    .command('endpoint [url]')
    .description('Configure a trusted local Bot API server for a bot')
    .option('--bot <id>', 'Bot ID to configure', 'primary')
    .option('--clear', 'Remove the custom endpoint')
    .option('-p, --password <password>', 'Vault password (or TAS_PASSWORD)')
    .action(async (url, options) => {
        if (options.clear && url) throw new Error('Pass either an endpoint URL or --clear');
        if (!options.clear && !url) throw new Error('Pass a Bot API URL or use --clear');

        const rawConfig = requireConfig(DATA_DIR);
        const password = await getAndVerifyPassword(options.password, DATA_DIR);
        const config = migrateConfigToV3(rawConfig, password);
        const bot = config.bots.find(entry => entry.id === options.bot);
        if (!bot) throw new Error(`Unknown bot ID: ${options.bot}`);

        if (options.clear) {
            delete bot.customApiUrl;
            saveConfig(DATA_DIR, config);
            console.log(chalk.green(`✓ Bot API endpoint cleared for "${bot.id}"`));
            return;
        }

        const customApiUrl = normalizeBotApiUrl(url);
        const resolved = resolveConfig(rawConfig, password);
        const resolvedBot = resolved.bots.find(entry => entry.id === bot.id);
        const client = new TelegramClient(DATA_DIR);
        const info = await client.initialize(resolvedBot.botToken, customApiUrl);

        bot.customApiUrl = customApiUrl;
        saveConfig(DATA_DIR, config);
        console.log(chalk.green(`✓ Local Bot API endpoint saved for "${bot.id}" (@${info.username})`));
    });

// ============== REMOTE INDEX RECOVERY ==============
const indexCmd = program
    .command('index')
    .description('Back up or rebuild the local SQLite index');

indexCmd
    .command('backup')
    .description('Publish a fresh encrypted index manifest to Telegram')
    .option('-p, --password <password>', 'Vault password (or TAS_PASSWORD)')
    .action(async (options) => {
        const rawConfig = requireConfig(DATA_DIR);
        const password = await getAndVerifyPassword(options.password, DATA_DIR);
        const config = resolveConfig(rawConfig, password);
        const pool = new TelegramPool(DATA_DIR, config.bots);
        const manifest = await backupRemoteManifest({ dataDir: DATA_DIR, password, config, telegramPool: pool });
        console.log(chalk.green(`✓ Encrypted recovery manifest published (${manifest.files} files, ${manifest.chunks} chunks)`));
    });

indexCmd
    .command('rebuild')
    .description('Rebuild index.db from the encrypted remote manifest')
    .option('-p, --password <password>', 'Vault password (or TAS_PASSWORD)')
    .option('--force', 'Replace the current index without an interactive confirmation')
    .action(async (options) => {
        const rawConfig = requireConfig(DATA_DIR);
        const password = await getAndVerifyPassword(options.password, DATA_DIR);
        const config = resolveConfig(rawConfig, password);
        const pool = new TelegramPool(DATA_DIR, config.bots);

        const spinner = ora('Downloading and authenticating remote manifest...').start();
        const manifest = await downloadRemoteManifest({ dataDir: DATA_DIR, password, config, telegramPool: pool });
        spinner.succeed(`Authenticated manifest: ${manifest.files.length} files, ${manifest.chunks.length} chunks`);

        const dbPath = path.join(DATA_DIR, 'index.db');
        let currentCount = 0;
        if (fs.existsSync(dbPath)) {
            const current = new FileIndex(dbPath);
            current.init();
            currentCount = current.getStats().file_count;
            current.close();
        }
        if (currentCount > 0 && !options.force) {
            if (!process.stdin.isTTY) throw new Error('Refusing to replace a non-empty index without --force');
            const { confirmed } = await inquirer.prompt([{
                type: 'confirm',
                name: 'confirmed',
                message: `Replace the current ${currentCount}-file index with the remote recovery point?`,
                default: false
            }]);
            if (!confirmed) return;
        }

        let backupPath = null;
        if (fs.existsSync(dbPath)) {
            backupPath = `${dbPath}.backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
            const current = new FileIndex(dbPath);
            current.init();
            current.db.pragma('wal_checkpoint(TRUNCATE)');
            current.close();
            fs.copyFileSync(dbPath, backupPath);
        }

        const rebuilt = new FileIndex(dbPath);
        rebuilt.init();
        rebuilt.importManifest(manifest);
        const integrity = rebuilt.db.pragma('integrity_check', { simple: true });
        rebuilt.close();
        if (integrity !== 'ok') throw new Error(`SQLite integrity check failed after rebuild: ${integrity}`);

        console.log(chalk.green(`✓ Rebuilt index with ${manifest.files.length} files`));
        if (backupPath) console.log(chalk.dim(`  Previous index backup: ${backupPath}`));
    });

indexCmd
    .command('repair')
    .description('Inspect incomplete legacy index records')
    .option('--remove-zero-chunk', 'Remove only records with no chunk metadata')
    .option('--yes', 'Confirm removal without an interactive prompt')
    .action(async (options) => {
        const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
        db.init();
        const incomplete = db.getIncompleteFileRecords();
        const zeroChunk = incomplete.filter(file => file.actual_chunks === 0);
        const partial = incomplete.filter(file => file.actual_chunks > 0);

        if (incomplete.length === 0) {
            console.log(chalk.green('\n✓ Index has no incomplete file records\n'));
            db.close();
            return;
        }

        console.log(chalk.yellow(`\n⚠ ${incomplete.length} incomplete file record(s) found\n`));
        if (zeroChunk.length > 0) {
            console.log(chalk.yellow(`  ${zeroChunk.length} record(s) have no chunk metadata and are hidden from mounts`));
            for (const file of zeroChunk.slice(0, 20)) {
                console.log(chalk.dim(`    ${file.filename}`));
            }
            if (zeroChunk.length > 20) console.log(chalk.dim(`    … and ${zeroChunk.length - 20} more`));
        }
        if (partial.length > 0) {
            console.log(chalk.yellow(`  ${partial.length} record(s) have only some expected chunks`));
            console.log(chalk.dim('    Leave these intact for manual recovery or a remote index rebuild'));
        }

        if (!options.removeZeroChunk) {
            console.log(chalk.dim('\nRun `tas index repair --remove-zero-chunk` to remove only records with no Telegram chunk metadata\n'));
            db.close();
            return;
        }

        if (zeroChunk.length === 0) {
            console.log(chalk.dim('\nNo zero-chunk records to remove\n'));
            db.close();
            return;
        }

        let confirmed = options.yes;
        if (!confirmed) {
            if (!process.stdin.isTTY) {
                db.close();
                throw new Error('Non-interactive repair requires --yes');
            }
            ({ confirmed } = await inquirer.prompt([{
                type: 'confirm',
                name: 'confirmed',
                message: `Remove ${zeroChunk.length} local record(s) with no chunk metadata?`,
                default: false
            }]));
        }

        if (confirmed) {
            const remove = db.db.transaction(records => {
                for (const file of records) db.deleteFileCascade(file.id);
            });
            remove(zeroChunk);
            console.log(chalk.green(`\n✓ Removed ${zeroChunk.length} zero-chunk index record(s)\n`));
        }
        db.close();
    });

// ============== PUSH COMMAND ==============
program
    .command('push <files...>')
    .description('Upload one or more files to Telegram storage')
    .option('-n, --name <name>', 'Custom name for the file (single-file uploads only)')
    .option('-p, --password <password>', 'Encryption password (uses TAS_PASSWORD env var if not provided)')
    .action(async (files, options) => {
        if (files.length > 1 && options.name) {
            console.error(chalk.red('✗ --name can only be used with a single file'));
            process.exit(1);
        }

        const rawConfig = requireConfig(DATA_DIR);

        // Get and verify password once for the whole batch
        const password = await getAndVerifyPassword(options.password, DATA_DIR);
        const config = resolveConfig(rawConfig, password);
        warnIfMultiBot(config);
        const telegramPool = new TelegramPool(DATA_DIR, config.bots);
        await telegramPool.initialize({ includeDisabled: false });

        const { ProgressBar } = await import('./utils/progress.js');
        let succeeded = 0;
        let failed = 0;

        for (const file of files) {
            const spinner = ora(`Preparing ${file}...`).start();
            try {
                if (!fs.existsSync(file)) {
                    spinner.fail(`File not found: ${file}`);
                    failed++;
                    continue;
                }
                if (!fs.statSync(file).isFile()) {
                    spinner.fail(`Not a file, skipping: ${file}`);
                    failed++;
                    continue;
                }

                spinner.text = 'Processing file...';
                let progressBar = null;

                const result = await processFile(file, {
                    password,
                    dataDir: DATA_DIR,
                    customName: options.name,
                    config,
                    telegramPool,
                    updateManifest: false,
                    onProgress: (msg) => {
                        if (!progressBar) spinner.text = `${file}: ${msg}`;
                    },
                    onByteProgress: ({ uploaded, total }) => {
                        if (!progressBar) {
                            spinner.stop();
                            progressBar = new ProgressBar({ label: `Uploading ${file}`, total });
                        }
                        progressBar.update(uploaded);
                    }
                });

                if (progressBar) {
                    progressBar.complete(`Uploaded: ${result.filename}`);
                } else {
                    spinner.succeed(`Uploaded: ${chalk.green(result.filename)}`);
                }
                console.log(chalk.dim(`  Hash: ${result.hash}`));
                console.log(chalk.dim(`  Size: ${formatBytes(result.originalSize)} → ${formatBytes(result.storedSize)}`));
                console.log(chalk.dim(`  Chunks: ${result.chunks}`));
                succeeded++;
            } catch (err) {
                spinner.fail(`Upload failed for ${file}: ${err.message}`);
                failed++;
            }
        }

        if (files.length > 1) {
            console.log(chalk.cyan(`\nDone: ${succeeded} uploaded, ${failed} failed\n`));
        }
        if (succeeded > 0) {
            try {
                await backupRemoteManifest({ dataDir: DATA_DIR, password, config, telegramPool });
                console.log(chalk.dim('Encrypted remote recovery manifest updated.'));
            } catch (error) {
                console.log(chalk.yellow(`⚠ Files uploaded, but recovery manifest update failed: ${error.message}`));
                process.exitCode = 1;
            }
        }
        if (failed > 0) process.exitCode = 1;
    });

// ============== PULL COMMAND ==============
program
    .command('pull <identifier> [output]')
    .description('Download a file from Telegram storage (by filename or hash)')
    .option('-o, --output <path>', 'Output path for the file')
    .option('--at <when>', 'Download the file as it was then, e.g. "yesterday" or "2026-12-24 18:30"')
    .option('-p, --password <password>', 'Encryption password (uses TAS_PASSWORD env var if not provided)')
    .action(async (identifier, output, options) => {
        const spinner = ora('Looking up file...').start();

        try {
            const rawConfig = requireConfig(DATA_DIR);

            // Find file in index
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            let fileRecord;
            if (options.at) {
                const moment = resolveMoment(db, options.at);
                fileRecord = findRecord(db.listFilesAt(moment.at), identifier);
                spinner.stop();
                printMoment(moment);
            } else {
                fileRecord = db.findByHash(identifier) || db.findByName(identifier);
            }
            if (!fileRecord) {
                spinner.fail(`File not found: ${identifier}${options.at ? ` (${options.at})` : ''}`);
                if (!options.at && findRecord(db.listVersions(), identifier)) {
                    console.log(chalk.dim(`  An old version exists. See it with \`tas history "${identifier}"\`.`));
                }
                db.close();
                process.exit(1);
            }
            db.close();

            spinner.stop();

            // Get and verify password
            const password = await getAndVerifyPassword(options.password, DATA_DIR);
            const config = resolveConfig(rawConfig, password);
            warnIfMultiBot(config);

            spinner.start('Downloading...');

            // Import progress bar
            const { ProgressBar } = await import('./utils/progress.js');
            let progressBar = null;

            const outputPath = output || options.output || resolveLogicalPath(process.cwd(), fileRecord.filename);
            await retrieveFile(fileRecord, {
                password,
                dataDir: DATA_DIR,
                outputPath,
                config,
                onProgress: (msg) => {
                    if (!progressBar) spinner.text = msg;
                },
                onByteProgress: ({ downloaded, total }) => {
                    if (!progressBar && total > 0) {
                        spinner.stop();
                        progressBar = new ProgressBar({ label: 'Downloading', total });
                    }
                    if (progressBar) progressBar.update(downloaded);
                }
            });

            if (progressBar) {
                progressBar.complete(`Downloaded: ${outputPath}`);
            } else {
                spinner.succeed(`Downloaded: ${chalk.green(outputPath)}`);
            }

        } catch (err) {
            spinner.fail(`Download failed: ${err.message}`);
            process.exit(1);
        }
    });

// ============== LIST COMMAND ==============
program
    .command('list')
    .alias('ls')
    .description('List all stored files')
    .option('-l, --long', 'Show detailed information')
    .option('--at <when>', 'List the files as they were then, e.g. "last tuesday"')
    .option('--json', 'Output as JSON (for scripting)')
    .action(async (options) => {
        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            const moment = options.at ? resolveMoment(db, options.at) : null;
            const files = moment ? db.listFilesAt(moment.at) : db.listAll();
            if (moment && !options.json) printMoment(moment);

            if (options.json) {
                console.log(JSON.stringify(files, null, 2));
                db.close();
                return;
            }

            if (files.length === 0) {
                console.log(chalk.yellow(moment
                    ? '\n📭 No files were stored at that time.\n'
                    : '\n📭 No files stored yet. Use `tas push <file>` to upload.\n'));
                db.close();
                return;
            }

            console.log(chalk.cyan(`\n📦 Stored Files (${files.length})\n`));

            if (options.long) {
                console.log(chalk.dim('HASH'.padEnd(16) + 'SIZE'.padEnd(12) + 'CHUNKS'.padEnd(8) + 'DATE'.padEnd(12) + 'FILENAME'));
                console.log(chalk.dim('─'.repeat(70)));

                for (const file of files) {
                    const hash = file.hash.substring(0, 12) + '...';
                    const size = formatBytes(file.original_size).padEnd(12);
                    const chunks = String(file.chunks).padEnd(8);
                    const date = new Date(file.created_at).toLocaleDateString().padEnd(12);
                    console.log(`${chalk.dim(hash.padEnd(16))}${size}${chunks}${date}${chalk.white(file.filename)}`);
                }
            } else {
                for (const file of files) {
                    console.log(`  ${chalk.blue('●')} ${file.filename} ${chalk.dim(`(${formatBytes(file.original_size)})`)}`);
                }
            }

            console.log();
            db.close();

        } catch (err) {
            console.error(chalk.red('Error listing files:'), err.message);
            process.exit(1);
        }
    });

// ============== DELETE COMMAND ==============
program
    .command('delete <identifier>')
    .alias('rm')
    .description('Remove a file (it stays restorable while history is on)')
    .option('--hard', 'Also erase its old versions and delete the Telegram messages')
    .option('-p, --password <password>', 'Encryption password (or TAS_PASSWORD)')
    .action(async (identifier, options) => {
        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            let fileRecord = db.findByHash(identifier) || db.findByName(identifier);
            if (!fileRecord) {
                console.log(chalk.red(`✗ File not found: ${identifier}`));
                process.exit(1);
            }

            const keepHistory = keepsHistory(requireConfig(DATA_DIR));
            if (!options.hard && keepHistory) {
                console.log(chalk.yellow(`  Note: you can bring it back later with \`tas restore "${fileRecord.filename}"\`. Use --hard to erase it and its old versions.`));
            } else if (!options.hard) {
                console.log(chalk.yellow('  Note: default delete removes the local index entry only — the encrypted copy stays on Telegram. Use --hard to also delete the Telegram message.'));
            } else {
                console.log(chalk.yellow('  Note: --hard deletes the Telegram message, but Telegram refuses to let bots delete messages older than 48 hours and may retain the underlying file blob (file_id can outlive the message). Treat as best-effort, not cryptographic erasure.'));
            }

            const { confirm } = await inquirer.prompt([
                {
                    type: 'confirm',
                    name: 'confirm',
                    message: `Delete "${fileRecord.filename}" from index${options.hard ? ', its old versions and the Telegram messages' : ' (Telegram copy retained)'}?`,
                    default: false
                }
            ]);

            if (confirm) {
                const rawConfig = requireConfig(DATA_DIR);
                const password = await getAndVerifyPassword(options.password, DATA_DIR);
                const config = resolveConfig(rawConfig, password);
                warnIfMultiBot(config);
                const client = new TelegramPool(DATA_DIR, config.bots);
                const before = db.exportManifest({ includeShares: true });
                let erasable = [];
                if (options.hard) erasable = db.purgeFile(fileRecord.id);
                else db.retireFile(fileRecord.id, { reason: 'deleted', keepHistory });

                try {
                    await backupRemoteManifest({ dataDir: DATA_DIR, password, config, telegramPool: client });
                } catch (error) {
                    db.importManifest(before);
                    throw new Error(`Delete rolled back because the recovery manifest could not be updated: ${error.message}`);
                }

                await deleteMessages(client, erasable);
                console.log(chalk.green(`✓ Removed "${fileRecord.filename}"`));
            }

        } catch (err) {
            console.error(chalk.red('Error deleting file:'), err.message);
            process.exit(1);
        }
    });

// ============== TIME TRAVEL ==============

/** Turn --at text into an index time, and note whether history reaches that far back. */
function resolveMoment(db, text) {
    const date = parseMoment(text);
    const at = toIndexTime(date);
    const completeSince = db.getHistoryCompleteSince();
    return { at, date, completeSince, complete: at >= completeSince };
}

function printMoment(moment) {
    console.log(chalk.cyan(`\n🕰  As it was on ${moment.date.toLocaleString()}`));
    if (!moment.complete) {
        console.log(chalk.yellow(
            `⚠ History is only complete since ${fromIndexTime(moment.completeSince).toLocaleString()}. ` +
            'Files changed or deleted before that may be missing here.'
        ));
    }
}

/** Same matching order as `tas pull`: exact hash, hash prefix, exact name, part of a name. */
function findRecord(records, identifier) {
    const needle = identifier.toLowerCase();
    return records.find(record => record.hash === identifier) ||
        records.find(record => record.hash.startsWith(identifier)) ||
        records.find(record => record.filename === identifier) ||
        records.find(record => record.filename.toLowerCase().includes(needle));
}

/** Delete messages and say how many Telegram refused (bots cannot delete after 48 hours). */
async function deleteMessages(pool, chunks) {
    let refused = 0;
    for (const chunk of chunks) {
        let deleted = false;
        try { deleted = await pool.deleteMessage(chunk.message_id, chunk.bot_id || null); } catch { }
        if (!deleted) refused++;
    }
    if (refused > 0) {
        console.log(chalk.yellow(
            `⚠ Telegram kept ${refused} of ${chunks.length} encrypted message(s). Bots cannot delete messages older than 48 hours; ` +
            'delete them in the bot\'s chat if you want them gone.'
        ));
    }
}

async function openVault(passwordOption) {
    const rawConfig = requireConfig(DATA_DIR);
    const password = await getAndVerifyPassword(passwordOption, DATA_DIR);
    const config = resolveConfig(rawConfig, password);
    warnIfMultiBot(config);
    return { password, config, pool: new TelegramPool(DATA_DIR, config.bots) };
}

program
    .command('restore <path>')
    .description('Bring back a file or folder from the past without uploading it again ("/" is everything)')
    .option('--at <when>', 'The moment to go back to. Without it, only deleted files come back')
    .option('-o, --output <folder>', 'Download the old files into this folder and leave the storage as it is')
    .option('-p, --password <password>', 'Encryption password (or TAS_PASSWORD)')
    .action(async (target, options) => {
        const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
        try {
            const rawConfig = requireConfig(DATA_DIR);
            db.init();
            const logical = normalizeLogicalPath(target, { allowRoot: true });
            const moment = options.at ? resolveMoment(db, options.at) : null;
            if (moment) printMoment(moment);
            const records = recordsUnder(moment ? db.listFilesAt(moment.at) : db.listDeleted(), logical);

            if (records.length === 0) {
                if (moment) throw new Error(`Nothing was stored at "${target}" at that time`);
                if (recordsUnder(db.listAll(), logical).length > 0) {
                    throw new Error(`Nothing deleted at "${target}". To go back to an older version, add --at, e.g. --at yesterday`);
                }
                throw new Error(`No deleted file found at "${target}". \`tas history\` lists what can be restored`);
            }

            const { password, config, pool } = await openVault(options.password);

            if (options.output) {
                let failed = 0;
                for (const record of records) {
                    const spinner = ora(`Downloading ${record.filename}...`).start();
                    try {
                        const outputPath = resolveLogicalPath(options.output, record.filename);
                        await retrieveFile(record, { password, dataDir: DATA_DIR, outputPath, config, telegramPool: pool });
                        spinner.succeed(outputPath);
                    } catch (error) {
                        failed++;
                        spinner.fail(`${record.filename}: ${error.message}`);
                    }
                }
                console.log(chalk.cyan(`\n${records.length - failed} downloaded, ${failed} failed\n`));
                if (failed > 0) process.exitCode = 1;
                return;
            }

            const before = db.exportManifest({ includeShares: true });
            const { restored, unchanged } = db.restoreRecords(records, { keepHistory: keepsHistory(rawConfig) });
            if (restored.length > 0) {
                try {
                    await backupRemoteManifest({ dataDir: DATA_DIR, password, config, telegramPool: pool });
                } catch (error) {
                    db.importManifest(before);
                    throw new Error(`Restore rolled back because the recovery manifest could not be updated: ${error.message}`);
                }
            }
            for (const filename of restored.slice(0, 20)) console.log(`  ${chalk.green('↩')} ${filename}`);
            if (restored.length > 20) console.log(chalk.dim(`  … and ${restored.length - 20} more`));
            console.log(chalk.green(`✓ Restored ${restored.length} file(s)`) +
                (unchanged.length > 0 ? chalk.dim(`, ${unchanged.length} already the same`) : ''));
        } catch (error) {
            console.error(chalk.red('✗ Restore failed:'), error.message);
            process.exitCode = 1;
        } finally {
            db.close();
        }
    });

const historyCmd = program
    .command('history [path]')
    .description('Show old versions of a file, or what changed recently')
    .option('--json', 'Output as JSON (for scripting)')
    .action(async (target, options) => {
        const rawConfig = requireConfig(DATA_DIR);
        const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
        db.init();
        try {
            const all = db.listVersions();
            let versions = all;
            if (target) {
                const logical = normalizeLogicalPath(target, { allowRoot: true });
                versions = recordsUnder(all, logical);
                if (versions.length === 0) {
                    const match = findRecord(all, target);
                    if (match) versions = all.filter(version => version.filename === match.filename);
                }
            }
            if (options.json) {
                console.log(JSON.stringify(versions, null, 2));
                return;
            }

            const stats = db.getHistoryStats();
            console.log(chalk.cyan(`\n🕰  ${target ? `Old versions of ${target}` : 'Recent changes'}\n`));
            if (versions.length === 0) console.log(chalk.dim('  No old versions yet.'));
            for (const version of versions.slice(0, 30)) {
                console.log(
                    `  ${chalk.blue('●')} ${version.filename} ${chalk.dim(`(${formatBytes(version.original_size)})`)}\n` +
                    chalk.dim(`      ${fromIndexTime(version.since).toLocaleString()} → ${version.reason} ${fromIndexTime(version.removed_at).toLocaleString()}`)
                );
            }
            if (versions.length > 30) console.log(chalk.dim(`  … and ${versions.length - 30} more (use --json for all)`));
            console.log(chalk.dim(`\n  ${stats.versions} old version(s), ${formatBytes(stats.bytes)} extra on Telegram. Complete since ${fromIndexTime(stats.completeSince).toLocaleString()}.`));
            if (!keepsHistory(rawConfig)) console.log(chalk.yellow('  History is off, so new changes are not kept. Turn it on with `tas history on`.'));
            console.log();
        } finally {
            db.close();
        }
    });

for (const [name, enabled, description] of [
    ['on', true, 'Keep old versions when files change or are deleted (default)'],
    ['off', false, 'Stop keeping old versions; the ones already kept stay until `tas history clear`']
]) {
    historyCmd.command(name).description(description).action(async () => {
        const rawConfig = requireConfig(DATA_DIR);
        if (keepsHistory(rawConfig) === enabled) {
            console.log(chalk.dim(`History is already ${name}`));
            return;
        }
        if (enabled) {
            // Changes made while it was off were not recorded.
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();
            db.setHistoryCompleteSince();
            db.close();
            delete rawConfig.history;
        } else {
            rawConfig.history = false;
        }
        saveConfig(DATA_DIR, rawConfig);
        console.log(chalk.green(`✓ History is ${name}`) + chalk.dim(' (restart a running `tas sync start` or `tas mount` to apply it there)'));
    });
}

historyCmd
    .command('clear [path]')
    .description('Forget old versions for good: all of them, or those of one file or folder')
    .option('--older-than <age>', 'Only versions that ended before this, e.g. "90 days"')
    .option('--yes', 'Skip the confirmation')
    .option('-p, --password <password>', 'Encryption password (or TAS_PASSWORD)')
    .action(async (target, options) => {
        const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
        try {
            requireConfig(DATA_DIR);
            db.init();
            const before = options.olderThan ? toIndexTime(parseMoment(options.olderThan)) : null;
            const pathPrefix = target ? normalizeLogicalPath(target) : null;
            const affected = recordsUnder(db.listVersions(), pathPrefix || '')
                .filter(version => before === null || version.removed_at <= before).length;
            if (affected === 0) {
                console.log(chalk.dim('No old versions to clear'));
                return;
            }
            if (!options.yes) {
                if (!process.stdin.isTTY) throw new Error('Clearing history without a terminal needs --yes');
                const { confirmed } = await inquirer.prompt([{
                    type: 'confirm',
                    name: 'confirmed',
                    message: `Forget ${affected} old version(s)? This cannot be undone. Current files are not touched.`,
                    default: false
                }]);
                if (!confirmed) return;
            }

            const { password, config, pool } = await openVault(options.password);
            const snapshot = db.exportManifest({ includeShares: true });
            const { versions, chunks } = db.clearVersions({ before, pathPrefix });
            try {
                await backupRemoteManifest({ dataDir: DATA_DIR, password, config, telegramPool: pool });
            } catch (error) {
                db.importManifest(snapshot);
                throw new Error(`Nothing was cleared because the recovery manifest could not be updated: ${error.message}`);
            }
            await deleteMessages(pool, chunks);
            console.log(chalk.green(`✓ Forgot ${versions} old version(s)`));
        } catch (error) {
            console.error(chalk.red('✗ Clear failed:'), error.message);
            process.exitCode = 1;
        } finally {
            db.close();
        }
    });

// ============== STATUS COMMAND ==============
program
    .command('status')
    .description('Show TAS status and statistics')
    .option('--json', 'Output as JSON (for scripting)')
    .action(async (options) => {
        const configPath = path.join(DATA_DIR, 'config.json');

        if (!fs.existsSync(configPath)) {
            if (options.json) {
                console.log(JSON.stringify({ initialized: false }));
            } else {
                console.log(chalk.yellow('\n⚠️  TAS not initialized. Run `tas init` first.\n'));
            }
            return;
        }

        const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
        const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
        db.init();

        const files = db.listAll();
        const totalSize = files.reduce((acc, f) => acc + f.original_size, 0);
        const storedSize = files.reduce((acc, f) => acc + f.stored_size, 0);
        const savings = totalSize > 0 ? Math.round((1 - storedSize / totalSize) * 100) : 0;
        const bots = getBotEntries(config);
        const history = { enabled: keepsHistory(config), ...db.getHistoryStats() };

        if (options.json) {
            console.log(JSON.stringify({
                initialized: true,
                createdAt: config.createdAt,
                username: config.username || 'unknown',
                botCount: bots.length,
                enabledBots: bots.filter(bot => bot.enabled !== false).length,
                remoteManifest: config.remoteManifest || null,
                fileCount: files.length,
                totalSize,
                storedSize,
                savingsPercent: savings,
                history,
                dataDir: DATA_DIR
            }, null, 2));
            db.close();
            return;
        }

        console.log(chalk.cyan('\n📊 TAS Status\n'));
        console.log(`  Initialized: ${chalk.white(new Date(config.createdAt).toLocaleDateString())}`);
        console.log(`  Telegram user: ${chalk.white('@' + (config.username || 'unknown'))}`);
        console.log(`  Bot pool: ${chalk.white(`${bots.filter(bot => bot.enabled !== false).length}/${bots.length} enabled`)}`);
        console.log(`  Recovery manifest: ${config.remoteManifest ? chalk.green(config.remoteManifest.createdAt) : chalk.yellow('not published yet')}`);
        console.log(`  Data dir: ${chalk.white(DATA_DIR)}`);
        console.log(`  Files stored: ${chalk.white(files.length)}`);
        console.log(`  Total size: ${chalk.white(formatBytes(totalSize))}`);
        console.log(`  Compressed: ${chalk.white(formatBytes(storedSize))} ${chalk.dim(`(${savings}% saved)`)}`);
        console.log(`  History: ${history.enabled ? chalk.white('on') : chalk.yellow('off')}${chalk.dim(`, ${history.versions} old version(s), ${formatBytes(history.bytes)} extra`)}`);
        console.log();
        db.close();
    });

// ============== MOUNT COMMAND ==============
program
    .command('mount <mountpoint>')
    .description('🔥 Mount Telegram storage as a local folder (Linux FUSE or current macFUSE)')
    .option('-p, --password <password>', 'Encryption password (uses TAS_PASSWORD env var if not provided)')
    .option('--allow-other', 'Allow other local users and services such as Samba to access the mount')
    .option('--at <when>', 'Mount everything read-only as it was then, e.g. "last tuesday" or "2026-12-24 18:30"')
    .action(async (mountpoint, options) => {
        // Check the time before asking for a password.
        let moment = null;
        if (options.at) {
            requireConfig(DATA_DIR);
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();
            moment = resolveMoment(db, options.at);
            db.close();
        }

        console.log(chalk.cyan('\n🗂️  Mounting Telegram as filesystem...\n'));

        const rawConfig = requireConfig(DATA_DIR);
        const password = await getAndVerifyPassword(options.password, DATA_DIR);
        const config = resolveConfig(rawConfig, password);

        const spinner = ora('Initializing filesystem...').start();

        try {
            // Resolve mount point to absolute path
            const absMount = path.resolve(mountpoint);

            // Dynamic import to avoid loading fuse-native if not needed
            const { TelegramFS } = await import('./fuse/mount.js');

            const tfs = new TelegramFS({
                dataDir: DATA_DIR,
                password,
                config,
                mountPoint: absMount,
                allowOther: options.allowOther,
                at: moment?.at
            });

            await tfs.initialize();
            await tfs.mount();

            spinner.succeed(`Mounted at ${chalk.green(absMount)}`);

            if (moment) {
                printMoment(moment);
                console.log(chalk.dim('   This folder is read-only. Copy out what you need, or use `tas restore`.'));
            } else {
                console.log(chalk.cyan('\n📁 Telegram storage is now a folder!\n'));
                console.log(chalk.dim('   Commands you can use:'));
                console.log(chalk.dim(`   ls ${absMount}          # List files`));
                console.log(chalk.dim(`   cp file.pdf ${absMount}/  # Upload`));
                console.log(chalk.dim(`   cat ${absMount}/file.txt  # Read`));
                console.log(chalk.dim(`   rm ${absMount}/file.pdf   # Delete`));
            }
            console.log();
            if (options.allowOther) {
                console.log(chalk.yellow('Shared access is enabled; Unix file permissions still apply'));
            }
            console.log(chalk.yellow('Press Ctrl+C to unmount'));

            // Handle graceful shutdown
            const cleanup = async () => {
                console.log(chalk.dim('\n\nUnmounting...'));
                await tfs.unmount();
                console.log(chalk.green('✓ Unmounted successfully'));
                process.exit(0);
            };

            process.on('SIGINT', cleanup);
            process.on('SIGTERM', cleanup);

            // Keep process running
            await new Promise(() => { });

        } catch (err) {
            spinner.fail(`Mount failed: ${err.message}`);
            console.log(chalk.dim('\nNote: FUSE requires libfuse to be installed:'));
            console.log(chalk.dim('  Ubuntu/Debian: sudo apt install fuse libfuse-dev'));
            console.log(chalk.dim('  Fedora: sudo dnf install fuse fuse-devel'));
            console.log(chalk.dim('  macOS: install current macFUSE and Xcode Command Line Tools, then reinstall TAS\n'));
            console.log(chalk.dim('  Samba: enable user_allow_other in /etc/fuse.conf and mount with --allow-other\n'));
            process.exit(1);
        }
    });

// ============== UNMOUNT COMMAND ==============
program
    .command('unmount <mountpoint>')
    .alias('umount')
    .description('Unmount a previously mounted Telegram folder')
    .action(async (mountpoint) => {
        const absMount = path.resolve(mountpoint);

        const spinner = ora('Unmounting...').start();

        try {
            const { execFileSync } = await import('child_process');

            // Match fuse-native's platform unmount mechanism without invoking a shell.
            const isMac = process.platform === 'darwin';
            const executable = isMac ? 'diskutil' : 'fusermount';
            const args = isMac ? ['unmount', 'force', absMount] : ['-u', absMount];
            execFileSync(executable, args, { stdio: 'pipe' });

            spinner.succeed(`Unmounted ${chalk.green(absMount)}`);
        } catch (err) {
            spinner.fail(`Unmount failed: ${err.message}`);
            const retry = process.platform === 'darwin' ? `diskutil unmount force ${absMount}` : `fusermount -u ${absMount}`;
            console.log(chalk.dim('\nTry: ' + retry));
            process.exit(1);
        }
    });

// ============== TAG COMMAND ==============
const tagCmd = program
    .command('tag')
    .description('Manage file tags');

tagCmd
    .command('add <file> <tags...>')
    .description('Add tags to a file')
    .option('-p, --password <password>', 'Encryption password (or TAS_PASSWORD)')
    .action(async (file, tags, options) => {
        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();
            const before = db.exportManifest({ includeShares: true });

            const fileRecord = db.findByHash(file) || db.findByName(file);
            if (!fileRecord) {
                console.log(chalk.red(`✗ File not found: ${file}`));
                process.exit(1);
            }

            for (const tag of tags) {
                db.addTag(fileRecord.id, tag);
            }

            const rawConfig = requireConfig(DATA_DIR);
            const password = await getAndVerifyPassword(options.password, DATA_DIR);
            const config = resolveConfig(rawConfig, password);
            try {
                await backupRemoteManifest({ dataDir: DATA_DIR, password, config });
            } catch (error) {
                db.importManifest(before);
                throw new Error(`Tag update rolled back because the recovery manifest failed: ${error.message}`);
            }

            const allTags = db.getFileTags(fileRecord.id);
            console.log(chalk.green(`✓ Tags updated for "${fileRecord.filename}"`));
            console.log(chalk.dim(`  Tags: ${allTags.join(', ')}`));

            db.close();
        } catch (err) {
            console.error(chalk.red('Error:'), err.message);
            process.exit(1);
        }
    });

tagCmd
    .command('remove <file> <tags...>')
    .description('Remove tags from a file')
    .option('-p, --password <password>', 'Encryption password (or TAS_PASSWORD)')
    .action(async (file, tags, options) => {
        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();
            const before = db.exportManifest({ includeShares: true });

            const fileRecord = db.findByHash(file) || db.findByName(file);
            if (!fileRecord) {
                console.log(chalk.red(`✗ File not found: ${file}`));
                process.exit(1);
            }

            for (const tag of tags) {
                db.removeTag(fileRecord.id, tag);
            }

            const rawConfig = requireConfig(DATA_DIR);
            const password = await getAndVerifyPassword(options.password, DATA_DIR);
            const config = resolveConfig(rawConfig, password);
            try {
                await backupRemoteManifest({ dataDir: DATA_DIR, password, config });
            } catch (error) {
                db.importManifest(before);
                throw new Error(`Tag update rolled back because the recovery manifest failed: ${error.message}`);
            }

            const allTags = db.getFileTags(fileRecord.id);
            console.log(chalk.green(`✓ Tags updated for "${fileRecord.filename}"`));
            console.log(chalk.dim(`  Tags: ${allTags.length > 0 ? allTags.join(', ') : '(none)'}`));

            db.close();
        } catch (err) {
            console.error(chalk.red('Error:'), err.message);
            process.exit(1);
        }
    });

tagCmd
    .command('list [tag]')
    .description('List all tags, or files with a specific tag')
    .action(async (tag) => {
        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            if (tag) {
                // List files with this tag
                const files = db.findByTag(tag);
                if (files.length === 0) {
                    console.log(chalk.yellow(`\n📭 No files with tag "${tag}"\n`));
                } else {
                    console.log(chalk.cyan(`\n🏷️  Files tagged "${tag}" (${files.length})\n`));
                    for (const file of files) {
                        console.log(`  ${chalk.blue('●')} ${file.filename} ${chalk.dim(`(${formatBytes(file.original_size)})`)}`);
                    }
                    console.log();
                }
            } else {
                // List all tags
                const tags = db.getAllTags();
                if (tags.length === 0) {
                    console.log(chalk.yellow('\n📭 No tags created yet. Use `tas tag add <file> <tag>` to add tags.\n'));
                } else {
                    console.log(chalk.cyan(`\n🏷️  All Tags (${tags.length})\n`));
                    for (const t of tags) {
                        console.log(`  ${chalk.blue('●')} ${t.tag} ${chalk.dim(`(${t.count} file${t.count > 1 ? 's' : ''})`)}`);
                    }
                    console.log();
                }
            }

            db.close();
        } catch (err) {
            console.error(chalk.red('Error:'), err.message);
            process.exit(1);
        }
    });

// ============== SYNC COMMAND ==============
const syncCmd = program
    .command('sync')
    .description('Folder sync (Dropbox-like auto-sync)');

syncCmd
    .command('add <folder>')
    .description('Register a folder for sync')
    .action(async (folder) => {
        try {
            const absPath = path.resolve(folder);

            if (!fs.existsSync(absPath)) {
                console.log(chalk.red(`✗ Folder not found: ${absPath}`));
                process.exit(1);
            }

            if (!fs.statSync(absPath).isDirectory()) {
                console.log(chalk.red(`✗ Not a directory: ${absPath}`));
                process.exit(1);
            }

            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            db.addSyncFolder(absPath);
            console.log(chalk.green(`✓ Added sync folder: ${absPath}`));
            console.log(chalk.dim('  Use `tas sync start` to begin syncing'));

            db.close();
        } catch (err) {
            console.error(chalk.red('Error:'), err.message);
            process.exit(1);
        }
    });

syncCmd
    .command('remove <folder>')
    .description('Remove a folder from sync')
    .action(async (folder) => {
        try {
            const absPath = path.resolve(folder);

            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            db.removeSyncFolder(absPath);
            console.log(chalk.green(`✓ Removed sync folder: ${absPath}`));

            db.close();
        } catch (err) {
            console.error(chalk.red('Error:'), err.message);
            process.exit(1);
        }
    });

syncCmd
    .command('status')
    .description('Show sync status')
    .action(async () => {
        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            const folders = db.getSyncFolders();
            const pending = db.getPendingUploads();
            const syncProcess = readSyncLock(DATA_DIR);

            if (syncProcess?.running) {
                console.log(chalk.green(`\n● Sync process running (PID ${syncProcess.pid})`));
            } else if (syncProcess) {
                console.log(chalk.yellow('\n○ Stale sync process lock will be recovered on next start'));
            } else {
                console.log(chalk.dim('\n○ Sync process not running'));
            }

            if (folders.length === 0) {
                console.log(chalk.yellow('\n📭 No folders registered for sync.'));
                console.log(chalk.dim('   Use `tas sync add <folder>` to add a folder.\n'));
            } else {
                console.log(chalk.cyan(`\n📁 Sync Folders (${folders.length})\n`));
                for (const folder of folders) {
                    const states = db.getFolderSyncStates(folder.id);
                    const status = folder.enabled ? chalk.green('enabled') : chalk.dim('disabled');
                    console.log(`  ${chalk.blue('●')} ${folder.local_path}`);
                    const unstored = db.getUnstoredSyncPaths(folder.id);
                    console.log(chalk.dim(
                        `    Status: ${status} | Files tracked: ${states.length} | Stored: ${states.length - unstored.length}`
                    ));
                    if (unstored.length > 0) {
                        console.log(chalk.yellow(`    ⚠ ${unstored.length} tracked file(s) have no stored copy:`));
                        for (const file of unstored.slice(0, 10)) console.log(chalk.dim(`      ${file}`));
                        if (unstored.length > 10) console.log(chalk.dim(`      … and ${unstored.length - 10} more`));
                        console.log(chalk.dim('      Sync skips these. To upload them again: `tas sync start --reupload-missing`'));
                    }
                }
                console.log();
            }

            if (pending.length > 0) {
                console.log(chalk.yellow(`↻ Pending uploads: ${pending.length}`));
                for (const upload of pending) {
                    console.log(chalk.dim(
                        `  ${upload.filename}: ${upload.uploaded_chunks}/${upload.total_chunks} chunks`
                    ));
                }
                console.log(chalk.dim('  `tas sync start` resumes these automatically.\n'));
            }

            db.close();
        } catch (err) {
            console.error(chalk.red('Error:'), err.message);
            process.exit(1);
        }
    });

syncCmd
    .command('start')
    .description('Start syncing all registered folders')
    .option('-p, --password <password>', 'Encryption password (uses TAS_PASSWORD env var if not provided)')
    .option('--password-file <path>', 'Read the encryption password from a private file')
    .option('-l, --limit <limit>', 'Bandwidth limit (e.g. 500k, 1m)')
    .option('--no-resume', 'Skip automatic recovery of interrupted uploads')
    .option('--reupload-missing', 'Upload tracked files again when their stored copy is gone')
    .action(async (options) => {
        console.log(chalk.cyan('\n🔄 Starting folder sync...\n'));

        let password;
        let config;
        try {
            const rawConfig = requireConfig(DATA_DIR);
            if (options.password && options.passwordFile) {
                throw new Error('Use either --password or --password-file, not both');
            }
            const passwordOption = options.passwordFile
                ? readPrivatePasswordFile(options.passwordFile)
                : options.password;
            password = await getAndVerifyPassword(passwordOption, DATA_DIR);
            config = resolveConfig(rawConfig, password);
        } catch (error) {
            console.error(chalk.red('Sync failed:'), error.message);
            process.exit(1);
        }

        let limitRate = null;
        if (options.limit) {
            const match = options.limit.match(/^(\d+)([kmg]?)$/i);
            if (!match) {
                console.error(chalk.red('Invalid limit format. Use e.g. 500k, 1m'));
                process.exit(1);
            }
            const val = parseInt(match[1]);
            const unit = match[2].toLowerCase();
            if (unit === 'k') limitRate = val * 1024;
            else if (unit === 'm') limitRate = val * 1024 * 1024;
            else if (unit === 'g') limitRate = val * 1024 * 1024 * 1024;
            else limitRate = val;

            console.log(chalk.dim(`   Bandwidth limit: ${options.limit}/s`));
        }

        let syncLock = null;
        try {
            syncLock = acquireSyncLock(DATA_DIR);
            const { SyncEngine } = await import('./sync/sync.js');

            const syncEngine = new SyncEngine({
                dataDir: DATA_DIR,
                password,
                config,
                limitRate,
                autoResume: options.resume,
                reuploadMissing: options.reuploadMissing
            });

            await syncEngine.initialize();

            // Set up event handlers
            syncEngine.on('sync-start', ({ folder }) => {
                console.log(chalk.blue(`📂 Scanning: ${folder}`));
            });

            syncEngine.on('sync-complete', ({ folder, uploaded, skipped }) => {
                console.log(chalk.green(`✓ Synced: ${uploaded} uploaded, ${skipped} unchanged`));
            });

            syncEngine.on('reupload-missing', ({ count }) => {
                console.log(chalk.cyan(`↻ ${count} tracked file(s) have no stored copy; uploading the ones still in this folder`));
            });

            syncEngine.on('scan-progress', (progress) => {
                if (progress.phase === 'discover') {
                    console.log(chalk.dim(
                        `  Scanning: ${progress.files} files across ${progress.directories} directories`
                    ));
                } else if (progress.phase === 'discovered') {
                    console.log(chalk.dim(
                        `  Found ${progress.files} files across ${progress.directories} directories`
                    ));
                } else if (progress.phase === 'check') {
                    console.log(chalk.dim(
                        `  Checked ${progress.checked}/${progress.total}: ${progress.file}`
                    ));
                }
            });

            syncEngine.on('file-upload-start', ({ file }) => {
                console.log(chalk.dim(`  ↑ Uploading: ${file}`));
            });

            syncEngine.on('file-upload-complete', ({ file }) => {
                console.log(chalk.green(`  ✓ Uploaded: ${file}`));
            });

            syncEngine.on('file-upload-error', ({ file, error }) => {
                console.log(chalk.red(`  ✗ Failed: ${file} - ${error}`));
            });

            syncEngine.on('manifest-error', ({ error }) => {
                console.log(chalk.yellow(`  ⚠ Files synced, but remote recovery manifest failed: ${error}`));
            });

            syncEngine.on('resume-upload-start', ({ file }) => {
                console.log(chalk.dim(`  ↻ Resuming: ${file}`));
            });

            syncEngine.on('resume-upload-complete', ({ file }) => {
                console.log(chalk.green(`  ✓ Resumed: ${file}`));
            });

            syncEngine.on('resume-upload-error', ({ file, error }) => {
                console.log(chalk.yellow(`  ⚠ Could not resume ${file}: ${error}`));
            });

            syncEngine.on('resume-complete', ({ completed, remaining }) => {
                console.log(chalk.cyan(`↻ Recovery complete: ${completed} resumed, ${remaining} still pending`));
            });

            syncEngine.on('staging-pruned', ({ removed, reclaimedBytes }) => {
                console.log(chalk.dim(`  Cleaned ${removed} stale staging director${removed === 1 ? 'y' : 'ies'} (${formatBytes(reclaimedBytes)})`));
            });

            syncEngine.on('watch-start', ({ folder }) => {
                console.log(chalk.cyan(`👁️  Watching: ${folder}`));
            });

            syncEngine.on('watch-error', ({ folder, error }) => {
                console.log(chalk.red(`  ✗ Cannot watch ${folder}: ${error}`));
            });

            // Install shutdown handlers before the initial scan. Large or slow
            // mounted folders must remain interruptible while startup is active.
            let stopping = false;
            const cleanup = () => {
                if (stopping) return;
                stopping = true;
                console.log(chalk.dim('\n\nStopping sync...'));
                syncEngine.stop();
                syncLock.release();
                console.log(chalk.green('✓ Sync stopped'));
                // A handled shutdown is clean. This also prevents
                // Restart=on-failure service managers from reviving it.
                process.exit(0);
            };
            const onSigint = () => cleanup();
            const onSigterm = () => cleanup();

            process.once('SIGINT', onSigint);
            process.once('SIGTERM', onSigterm);

            // Start syncing
            await syncEngine.start();

            if (!syncEngine.running) return;

            console.log(chalk.cyan('\n✨ Sync active! Watching for changes...'));
            console.log(chalk.dim(`Process ID: ${process.pid}`));
            console.log(chalk.yellow('Press Ctrl+C to stop\n'));

            // Keep process running
            await new Promise(() => { });

        } catch (err) {
            syncLock?.release();
            console.error(chalk.red('Sync failed:'), err.message);
            process.exit(1);
        }
    });

syncCmd
    .command('pull')
    .description('Download all Telegram files to sync folders (two-way sync)')
    .option('-p, --password <password>', 'Encryption password (uses TAS_PASSWORD env var if not provided)')
    .action(async (options) => {
        console.log(chalk.cyan('\n📥 Pulling files from Telegram...\n'));

        const rawConfig = requireConfig(DATA_DIR);
        const password = await getAndVerifyPassword(options.password, DATA_DIR);
        const config = resolveConfig(rawConfig, password);
        warnIfMultiBot(config);

        const spinner = ora('Loading...').start();

        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            const folders = db.getSyncFolders();
            if (folders.length === 0) {
                spinner.warn('No sync folders registered. Use `tas sync add <folder>` first.');
                process.exit(0);
            }

            // Get all files from Telegram index
            const files = db.listAll();
            if (files.length === 0) {
                spinner.info('No files in Telegram storage.');
                process.exit(0);
            }

            spinner.succeed(`Found ${files.length} files in Telegram`);

            // Download each file that matches a sync folder.
            // Remote files are stored under their sync relative path
            // (customName at upload time), so join directly. A local file
            // is skipped only when its content hash matches the index —
            // existence alone is not enough (edited files must re-pull).
            // Each file goes to the first folder only to avoid duplicates
            // when several folders are registered.
            let downloaded = 0;
            let skipped = 0;
            const { hashFile } = await import('./crypto/encryption.js');
            const telegramPool = new TelegramPool(DATA_DIR, config.bots);

            for (const file of files) {
                const folder = folders[0];
                let targetPath;
                try {
                    targetPath = resolveLogicalPath(folder.local_path, file.filename);
                } catch (error) {
                    console.log(chalk.red(`  ✗ Refusing unsafe logical path ${file.filename}: ${error.message}`));
                    continue;
                }

                // Skip only when local content already matches the index
                if (fs.existsSync(targetPath) && fs.statSync(targetPath).isFile()) {
                    try {
                        const localHash = await hashFile(targetPath);
                        if (localHash === file.hash) {
                            skipped++;
                            continue;
                        }
                        console.log(chalk.yellow(`  ↻ Updating modified file: ${file.filename}`));
                    } catch {
                        // Hash failed — fall through and re-download
                    }
                }

                // Ensure directory exists
                const targetDir = path.dirname(targetPath);
                if (!fs.existsSync(targetDir)) {
                    fs.mkdirSync(targetDir, { recursive: true });
                }

                console.log(chalk.dim(`  ↓ Downloading: ${file.filename}`));

                try {
                    await retrieveFile(file, {
                        password,
                        dataDir: DATA_DIR,
                        outputPath: targetPath,
                        config,
                        telegramPool,
                        onProgress: () => { }
                    });

                    // Update sync state
                    const hash = await hashFile(targetPath);
                    const stats = fs.statSync(targetPath);
                    db.updateSyncState(folder.id, file.filename, hash, stats.mtimeMs);

                    console.log(chalk.green(`  ✓ Downloaded: ${file.filename}`));
                    downloaded++;
                } catch (err) {
                    console.log(chalk.red(`  ✗ Failed: ${file.filename} - ${err.message}`));
                }
            }

            console.log(chalk.green(`\n✓ Pull complete: ${downloaded} downloaded, ${skipped} skipped\n`));

            db.close();
        } catch (err) {
            spinner.fail(`Pull failed: ${err.message}`);
            process.exit(1);
        }
    });

// ============== VERIFY COMMAND ==============
program
    .command('verify')
    .description('Check Telegram references; use --deep to download, decrypt, and hash every file')
    .option('-p, --password <password>', 'Encryption password')
    .option('--deep', 'Download, authenticate, decompress, and SHA-256 verify every file')
    .action(async (options) => {
        console.log(chalk.cyan('\n🔍 Verifying file integrity...\n'));

        const rawConfig = requireConfig(DATA_DIR);
        const password = await getAndVerifyPassword(options.password, DATA_DIR);
        const config = resolveConfig(rawConfig, password);
        warnIfMultiBot(config);

        const spinner = ora('Checking files...').start();

        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            const files = db.listAll();
            if (files.length === 0) {
                spinner.info('No files in storage.');
                process.exit(0);
            }

            spinner.text = 'Connecting to Telegram...';

            const client = new TelegramPool(DATA_DIR, config.bots);

            spinner.succeed(`Checking ${files.length} files...`);

            let valid = 0;
            let missing = 0;
            let errors = [];
            const verifyDir = options.deep ? fs.mkdtempSync(path.join(os.tmpdir(), 'tas-verify-')) : null;

            for (const file of files) {
                const chunks = db.getChunks(file.id);
                let fileValid = true;

                for (const chunk of chunks) {
                    try {
                        // Try to get file info from Telegram
                        if (!chunk.file_telegram_id) {
                            fileValid = false;
                            errors.push({ file: file.filename, error: 'Missing Telegram file ID' });
                            break;
                        }

                        // Check if file is accessible (will throw if deleted)
                        await client.getFile(chunk.file_telegram_id, chunk.bot_id || null);
                    } catch (err) {
                        fileValid = false;
                        errors.push({
                            file: file.filename,
                            chunk: chunk.chunk_index,
                            error: err.message.includes('file') ? 'File deleted from Telegram' : err.message
                        });
                        break;
                    }
                }

                if (fileValid && options.deep) {
                    try {
                        const verifyPath = path.join(verifyDir, String(file.id));
                        await retrieveFile(file, {
                            password,
                            dataDir: DATA_DIR,
                            outputPath: verifyPath,
                            config,
                            telegramPool: client
                        });
                        try { fs.unlinkSync(verifyPath); } catch { }
                    } catch (error) {
                        fileValid = false;
                        errors.push({ file: file.filename, error: `Deep verification failed: ${error.message}` });
                    }
                }

                if (fileValid) {
                    console.log(`  ${chalk.green('✓')} ${file.filename}`);
                    valid++;
                } else {
                    console.log(`  ${chalk.red('✗')} ${file.filename} ${chalk.dim('(missing)')}`);
                    missing++;
                }
            }

            console.log();
            if (verifyDir) {
                try { fs.rmSync(verifyDir, { recursive: true, force: true }); } catch { }
            }
            console.log(chalk.cyan('📊 Verification Results'));
            console.log(`   Valid: ${chalk.green(valid)}`);
            console.log(`   Missing: ${chalk.red(missing)}`);

            if (errors.length > 0) {
                console.log(chalk.yellow('\n⚠️  Issues found:'));
                for (const err of errors) {
                    console.log(chalk.dim(`   ${err.file}: ${err.error}`));
                }
                console.log(chalk.dim('\n   Tip: Re-upload missing files with `tas push <file>`'));
            } else {
                console.log(chalk.green('\n✨ All files intact!'));
            }

            console.log();
            db.close();

        } catch (err) {
            spinner.fail(`Verification failed: ${err.message}`);
            process.exit(1);
        }
    });

// Helper function
function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1);
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

// ============== SEARCH COMMAND ==============
program
    .command('search <query>')
    .description('Search files by name or tag')
    .option('-t, --tag', 'Search by tag instead of filename')
    .action(async (query, options) => {
        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            const results = options.tag
                ? db.searchByTag(query)
                : db.search(query);

            if (results.length === 0) {
                console.log(chalk.yellow(`\n📭 No files found matching "${query}"\n`));
                db.close();
                return;
            }

            console.log(chalk.cyan(`\n🔍 Search Results for "${query}" (${results.length})\n`));

            for (const file of results) {
                const tags = file.tags ? chalk.dim(` [${file.tags}]`) : '';
                console.log(`  ${chalk.blue('●')} ${file.filename} ${chalk.dim(`(${formatBytes(file.original_size)})`)}${tags}`);
            }

            console.log();
            db.close();
        } catch (err) {
            console.error(chalk.red('Search failed:'), err.message);
            process.exit(1);
        }
    });

// ============== RESUME COMMAND ==============
program
    .command('resume')
    .description('Resume interrupted uploads')
    .option('-p, --password <password>', 'Encryption password (uses TAS_PASSWORD env var if not provided)')
    .option('-y, --yes', 'Resume all pending uploads without prompting')
    .option('--clear', 'Clear pending uploads and staged files instead of resuming')
    .action(async (options) => {
        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            const pending = db.getPendingUploads();
            // Leftovers from pre-2.5 interrupted uploads (before processFile
            // cleaned up partial rows atomically). Offer to clear them so a
            // retry doesn't hit a phantom "duplicate hash".
            let orphans = [];
            try { orphans = db.getIncompleteUploads(); } catch { orphans = []; }

            if (pending.length === 0 && orphans.length === 0) {
                console.log(chalk.yellow('\n📭 No interrupted uploads found.\n'));
                db.close();
                return;
            }

            if (orphans.length > 0) {
                console.log(chalk.yellow(`\n⚠ ${orphans.length} incomplete file record(s) from interrupted uploads (pre-2.5):\n`));
                for (const o of orphans) {
                    console.log(`  ${chalk.blue('●')} ${o.filename} ${chalk.dim(`(${o.actual_chunks}/${o.chunks} chunks)`)}`);
                }
                console.log(chalk.dim('\n  Current versions clean up partial uploads automatically.'));
                console.log(chalk.dim('  Clear these leftovers, then re-run `tas push <file>` to retry.\n'));

                const { clearOrphans } = await inquirer.prompt([
                    {
                        type: 'confirm',
                        name: 'clearOrphans',
                        message: 'Delete incomplete file records now?',
                        default: true
                    }
                ]);
                if (clearOrphans) {
                    for (const o of orphans) {
                        try { db.deleteFileCascade(o.id); } catch { }
                    }
                    console.log(chalk.green('✓ Cleared incomplete uploads — retry with `tas push <file>`'));
                }
                orphans = [];
            }

            if (pending.length === 0) {
                db.close();
                return;
            }

            console.log(chalk.cyan(`\n🔄 Pending Uploads (${pending.length})\n`));

            for (const upload of pending) {
                const progress = Math.round((upload.uploaded_chunks / upload.total_chunks) * 100);
                console.log(`  ${chalk.blue('●')} ${upload.filename}`);
                console.log(chalk.dim(`    Progress: ${upload.uploaded_chunks}/${upload.total_chunks} chunks (${progress}%)`));
                console.log(chalk.dim(`    Started: ${new Date(upload.created_at).toLocaleString()}`));
            }

            console.log();

            let action = options.clear ? 'clear' : options.yes ? 'resume' : null;
            if (!action) {
                ({ action } = await inquirer.prompt([
                    {
                        type: 'list',
                        name: 'action',
                        message: 'What would you like to do?',
                        choices: [
                            { name: 'Resume all pending uploads', value: 'resume' },
                            { name: 'Clear all pending uploads', value: 'clear' },
                            { name: 'Cancel', value: 'cancel' }
                        ]
                    }
                ]));
            }

            if (action === 'cancel') {
                db.close();
                return;
            }

            if (action === 'clear') {
                const rawConfig = requireConfig(DATA_DIR);
                const password = await getAndVerifyPassword(options.password, DATA_DIR);
                const config = resolveConfig(rawConfig, password);
                const result = await clearPendingUploads({ dataDir: DATA_DIR, config, db });
                console.log(chalk.green(`✓ Cleared ${result.cleared} pending upload${result.cleared === 1 ? '' : 's'}`));
                db.close();
                return;
            }

            // Resume uploads
            const rawConfig = loadConfig(DATA_DIR);
            if (!rawConfig) {
                console.log(chalk.red('✗ TAS not initialized.'));
                db.close();
                return;
            }

            // Get and verify password
            const password = await getAndVerifyPassword(options.password, DATA_DIR);
            const config = resolveConfig(rawConfig, password);
            warnIfMultiBot(config);

            const result = await resumePendingUploads({
                dataDir: DATA_DIR,
                password,
                config,
                db,
                onUploadStart: upload => console.log(chalk.cyan(`\n📤 Resuming: ${upload.filename}`)),
                onChunkStart: (upload, chunk) => console.log(
                    chalk.dim(`  ↑ Uploading chunk ${chunk.chunk_index + 1}/${upload.total_chunks}...`)
                ),
                onUploadComplete: upload => console.log(chalk.green(`  ✓ Completed: ${upload.filename}`)),
                onUploadError: (upload, error) => console.log(chalk.red(`  ✗ ${upload.filename}: ${error.message}`)),
                onManifestError: error => console.log(
                    chalk.yellow(`\n⚠ Uploads resumed, but recovery manifest failed: ${error.message}\n`)
                )
            });
            db.close();
            if (result.remaining === 0) {
                const suffix = result.manifestUpdated ? ' and recovery manifest updated' : '';
                console.log(chalk.green(`\n✨ All uploads resumed${suffix}!\n`));
            } else {
                console.log(chalk.yellow(`\n⚠ ${result.remaining} upload(s) remain incomplete. Review the errors above or clear them with \`tas resume --clear\`.\n`));
                process.exitCode = 1;
            }

        } catch (err) {
            console.error(chalk.red('Resume failed:'), err.message);
            process.exit(1);
        }
    });

// ============== SHARE COMMAND ==============
const shareCmd = program
    .command('share')
    .description('🔗 Share files via temporary download links');

shareCmd
    .command('create <file>')
    .description('Create a temporary download link for a file')
    .option('-e, --expire <duration>', 'Expiry duration (e.g. 1h, 24h, 7d)', '24h')
    .option('-m, --max-downloads <n>', 'Maximum number of downloads', '1')
    .option('--port <port>', 'HTTP server port', '3000')
    .option('--host <host>', 'HTTP server bind address (default 127.0.0.1; use 0.0.0.0 for LAN)', '127.0.0.1')
    .option('-p, --password <password>', 'Encryption password')
    .action(async (file, options) => {
        console.log(chalk.cyan('\n🔗 Creating share link...\n'));

        const rawConfig = requireConfig(DATA_DIR);
        const password = await getAndVerifyPassword(options.password, DATA_DIR);
        const config = resolveConfig(rawConfig, password);

        const spinner = ora('Setting up...').start();

        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            const fileRecord = db.findByHash(file) || db.findByName(file);
            if (!fileRecord) {
                spinner.fail(`File not found: ${file}`);
                process.exit(1);
            }

            // Generate token and calculate expiry
            const { generateToken, parseDuration } = await import('./share/server.js');
            const token = generateToken();
            const expiresAt = new Date(Date.now() + parseDuration(options.expire)).toISOString();
            const maxDownloads = parseInt(options.maxDownloads) || 1;

            // Add share to DB
            db.addShare(fileRecord.id, token, expiresAt, maxDownloads);

            // Start share server
            const { ShareServer } = await import('./share/server.js');
            const port = parseInt(options.port) || 3000;

            const server = new ShareServer({
                dataDir: DATA_DIR,
                password,
                config,
                port,
                host: options.host || '127.0.0.1'
            });

            await server.initialize();
            await server.start();

            spinner.succeed('Share server running!');

            console.log(chalk.cyan('\n📎 Share Links:\n'));
            console.log(`  ${chalk.white('Local:')}    ${chalk.green(`http://localhost:${port}/d/${token}`)}`);
            if (options.host && options.host !== '127.0.0.1' && options.host !== 'localhost') {
                console.log(`  ${chalk.white('Network:')}  ${chalk.green(`http://${options.host === '0.0.0.0' ? '<your-lan-ip>' : options.host}:${port}/d/${token}`)}`);
                if (options.host === '0.0.0.0') {
                    console.log(chalk.yellow('  ⚠ Bound to all interfaces — anyone on your network can fetch this link until it expires.'));
                }
            } else {
                console.log(chalk.dim('  (LAN sharing disabled — bound to localhost. Re-run with --host 0.0.0.0 to share on your network.)'));
            }
            console.log();
            console.log(chalk.dim(`  File:       ${fileRecord.filename}`));
            console.log(chalk.dim(`  Expires:    ${options.expire}`));
            console.log(chalk.dim(`  Downloads:  ${maxDownloads} max`));
            console.log(chalk.dim(`  Token:      ${token.substring(0, 8)}...`));
            console.log();
            console.log(chalk.yellow('Press Ctrl+C to stop the share server'));

            // Handle graceful shutdown
            const cleanup = async () => {
                console.log(chalk.dim('\n\nStopping share server...'));
                await server.stop();
                console.log(chalk.green('✓ Share server stopped'));
                process.exit(0);
            };

            process.on('SIGINT', cleanup);
            process.on('SIGTERM', cleanup);

            // Keep process running
            await new Promise(() => { });

        } catch (err) {
            spinner.fail(`Share failed: ${err.message}`);
            process.exit(1);
        }
    });

shareCmd
    .command('list')
    .description('List all active share links')
    .action(async () => {
        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            // Clean expired first
            const cleaned = db.cleanExpiredShares();
            if (cleaned > 0) {
                console.log(chalk.dim(`  (${cleaned} expired shares cleaned)`));
            }

            const shares = db.listShares();

            if (shares.length === 0) {
                console.log(chalk.yellow('\n📭 No active shares. Use `tas share create <file>` to create one.\n'));
            } else {
                console.log(chalk.cyan(`\n🔗 Active Shares (${shares.length})\n`));

                for (const share of shares) {
                    const expired = new Date(share.expires_at) < new Date();
                    const status = expired
                        ? chalk.red('expired')
                        : chalk.green('active');

                    console.log(`  ${chalk.blue('●')} ${share.filename}`);
                    console.log(chalk.dim(`    Token: ${share.token.substring(0, 8)}...  Status: ${status}  Downloads: ${share.download_count}/${share.max_downloads}`));
                    console.log(chalk.dim(`    Expires: ${new Date(share.expires_at).toLocaleString()}`));
                }
                console.log();
            }

            db.close();
        } catch (err) {
            console.error(chalk.red('Error:'), err.message);
            process.exit(1);
        }
    });

shareCmd
    .command('revoke <token>')
    .description('Revoke a share link')
    .action(async (token) => {
        try {
            const db = new FileIndex(path.join(DATA_DIR, 'index.db'));
            db.init();

            // Support partial token match
            const shares = db.listShares();
            const match = shares.find(s => s.token === token || s.token.startsWith(token));

            if (!match) {
                console.log(chalk.red(`✗ Share not found: ${token}`));
                process.exit(1);
            }

            db.revokeShare(match.token);
            console.log(chalk.green(`✓ Revoked share for "${match.filename}"`));

            db.close();
        } catch (err) {
            console.error(chalk.red('Error:'), err.message);
            process.exit(1);
        }
    });

// ============== DOCTOR COMMAND ==============
program
    .command('doctor')
    .description('🩺 Run self-diagnostics and check system health')
    .option('-p, --password <password>', 'Encryption password (to verify every configured Telegram bot)')
    .action(async (options) => {
        console.log(chalk.cyan('\n🩺 TAS Doctor — System Health Check\n'));

        const checks = [];
        let configuredBots = [];
        const ok = (label) => { checks.push({ label, status: 'ok' }); console.log(chalk.green(`  ✓ ${label}`)); };
        const warn = (label, detail) => { checks.push({ label, status: 'warn', detail }); console.log(chalk.yellow(`  ⚠ ${label}`) + chalk.dim(` — ${detail}`)); };
        const fail = (label, detail) => { checks.push({ label, status: 'fail', detail }); console.log(chalk.red(`  ✗ ${label}`) + chalk.dim(` — ${detail}`)); };

        // 1. Check Node.js version
        const nodeVer = process.versions.node;
        const major = parseInt(nodeVer.split('.')[0]);
        if (major >= 18) ok(`Node.js ${nodeVer}`);
        else warn(`Node.js ${nodeVer}`, 'Requires >= 18.0.0');

        // 2. Check data directory
        if (fs.existsSync(DATA_DIR)) ok(`Data directory: ${DATA_DIR}`);
        else warn('Data directory missing', `Run \`tas init\` to create ${DATA_DIR}`);

        // 3. Check config
        const configPath = path.join(DATA_DIR, 'config.json');
        if (fs.existsSync(configPath)) {
            try {
                const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
                if (config.configVersion === 3 && Array.isArray(config.bots)) {
                    const enabled = config.bots.filter(bot => bot.enabled !== false).length;
                    ok(`Config v3 (${config.bots.length} bot(s), ${enabled} enabled)`);
                    if (enabled > 1) warn('Experimental multi-bot mode enabled', MULTI_BOT_WARNING);
                }
                else if (config.configVersion === 2) ok('Config v2 (encrypted token)');
                else if (config.botToken) warn('Config v1 (plaintext token)', 'Re-run `tas init` to encrypt token');
                else fail('Config invalid', 'Missing bot token');

                configuredBots = getBotEntries(config);
                if (configuredBots.length > 0 && configuredBots.every(bot => bot.chatId !== undefined && bot.chatId !== null)) {
                    ok(`Storage chats configured: ${configuredBots.length}`);
                }
                else fail('Chat ID missing', 'Run `tas init`');

                const endpointCount = configuredBots.filter(bot => bot.customApiUrl).length;
                if (endpointCount > 0) ok(`Custom Bot API endpoint configured for ${endpointCount} bot(s)`);
            } catch (e) {
                fail('Config corrupted', e.message);
            }
        } else {
            warn('Config not found', 'Run `tas init`');
        }

        // 4. Check database
        const dbPath = path.join(DATA_DIR, 'index.db');
        if (fs.existsSync(dbPath)) {
            try {
                const db = new FileIndex(dbPath);
                db.init();
                const stats = db.getStats();
                ok(`Database: ${stats.file_count} files, ${formatBytes(stats.total_original)} total`);
                const integrity = db.getFileIntegritySummary();
                const zeroChunkFiles = Number(integrity.zero_chunk_files || 0);
                const incompleteFiles = Number(integrity.incomplete_files || 0);
                const partialFiles = Math.max(0, incompleteFiles - zeroChunkFiles);
                if (zeroChunkFiles > 0) {
                    warn(
                        `${zeroChunkFiles} file record(s) have no chunk metadata`,
                        'They are hidden from mounts. Run `tas index repair` to inspect them.'
                    );
                }
                if (partialFiles > 0) {
                    warn(
                        `${partialFiles} file record(s) have incomplete chunk sets`,
                        'They are hidden from mounts. Preserve them for manual recovery or use `tas index rebuild`.'
                    );
                }
                const oversized = db.db.prepare('SELECT COUNT(*) AS count FROM chunks WHERE size > ?')
                    .get(HOSTED_BOT_API_DOWNLOAD_LIMIT).count;
                if (oversized > 0) {
                    const endpointHint = configuredBots.some(bot => bot.customApiUrl)
                        ? 'A custom endpoint is configured. Every bot that owns an oversized chunk must use one.'
                        : 'Run a local Bot API server, then set it with `tas bot endpoint <url> --password <password>`.';
                    warn(
                        `${oversized} legacy chunk(s) exceed the hosted 20 MB getFile limit`,
                        `${endpointHint} New uploads use 19 MiB payloads.`
                    );
                } else {
                    ok('Chunk sizes are hosted Bot API round-trip safe');
                }
                const configuredIds = new Set(configuredBots.map(bot => bot.id));
                for (const owner of db.getChunkOwners()) {
                    if (configuredBots.length === 0 || configuredIds.has(owner.bot_id)) continue;
                    fail(
                        `${owner.count} stored chunk(s) belong to bot "${owner.bot_id}", which is not configured`,
                        `Their files cannot be read. Add the same Telegram bot back with \`tas bot add --name ${owner.bot_id}\`.`
                    );
                }
                const leftOut = loadConfig(DATA_DIR)?.remoteManifest?.versionsLeftOut || 0;
                if (leftOut > 0) {
                    warn(
                        `${leftOut} old version(s) did not fit in the recovery manifest`,
                        'Current files are safe. These old versions are lost if index.db is lost. Trim with `tas history clear --older-than "90 days"`.'
                    );
                }
                db.close();
            } catch (e) {
                fail('Database error', e.message);
            }
        } else {
            warn('Database not found', 'Will be created on first upload');
        }

        // 5. Check the native FUSE stack with a real mount/read/unmount smoke test
        try {
            const { checkFuseRuntime } = await import('./fuse/mount.js');
            const fuse = await checkFuseRuntime();
            if (fuse.supported) ok('FUSE runtime: mount → readdir → unmount passed');
            else warn('FUSE mount unavailable', fuse.reason);
        } catch (e) {
            warn('FUSE smoke test failed', e.message);
        }

        // 6. Check disk space
        try {
            const { execFileSync } = await import('child_process');
            const df = execFileSync('df', ['-h', DATA_DIR], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
            const lines = df.split('\n');
            if (lines.length > 1) {
                const parts = lines[1].split(/\s+/);
                const avail = parts[3] || 'unknown';
                const usage = parts[4] || 'unknown';
                if (parseInt(usage) > 90) warn(`Disk space: ${avail} free (${usage} used)`, 'Running low!');
                else ok(`Disk space: ${avail} free (${usage} used)`);
            }
        } catch (e) { /* ignore */ }

        // 7. Security check
        const iterations = 600000;
        ok(`Encryption: AES-256-GCM, PBKDF2-SHA512 ${iterations.toLocaleString()} iterations`);

        // 8. Telegram connectivity (authenticated only when we can decrypt
        // the token without prompting — never block doctor on a password).
        try {
            const cfgRaw = loadConfig(DATA_DIR);
            const pw = options.password || process.env.TAS_PASSWORD;
            if (!cfgRaw) {
                warn('Telegram connectivity not checked', 'Run `tas init` first');
            } else if (cfgRaw.botToken || pw) {
                if (!cfgRaw.botToken && !verifyPassword(pw, cfgRaw)) throw new Error('Incorrect password');
                const { bots } = resolveConfig(cfgRaw, pw);
                for (const bot of bots) {
                    try {
                        const me = await new TelegramClient(DATA_DIR).initialize(bot.botToken, bot.customApiUrl || null);
                        ok(`Telegram connectivity: "${bot.id}" OK (@${me.username})`);
                    } catch (e) {
                        fail(`Telegram connectivity: "${bot.id}" failed`, e.message);
                    }
                }
            } else {
                warn('Telegram connectivity not checked', 'Set TAS_PASSWORD or use --password to verify');
            }
        } catch (e) {
            fail('Telegram connectivity failed', e.message);
        }

        // Summary
        const fails = checks.filter(c => c.status === 'fail').length;
        const warns = checks.filter(c => c.status === 'warn').length;
        console.log();
        if (fails > 0) console.log(chalk.red(`  ${fails} issue(s) found. Please fix them above.`));
        else if (warns > 0) console.log(chalk.yellow(`  ${warns} warning(s). System is functional.`));
        else console.log(chalk.green('  ✨ All systems go! TAS is healthy.'));
        console.log();
    });

program.parse();
