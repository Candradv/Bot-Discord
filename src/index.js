const { Client, GatewayIntentBits, Partials, Collection, Options } = require('discord.js');
const { config, validateConfig } = require('./config');
const { loadEvents } = require('./handlers/eventHandler');
const { loadCommands } = require('./handlers/commandHandler');
const logger = require('./utils/logger');

// Global process error handlers
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled Promise Rejection:', reason);
});

process.on('uncaughtException', (error) => {
  logger.error('Uncaught Exception:', error);
});

// Initialize Discord Client with minimal intents & memory-optimized caches
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.DirectMessages,
  ],
  partials: [Partials.Channel, Partials.Message],
  makeCache: Options.cacheWithLimits({
    ...Options.DefaultMakeCacheSettings,
    MessageManager: 0,
    GuildMessageManager: 0,
    DMMessageManager: 0,
    ReactionManager: 0,
    ReactionUserManager: 0,
    GuildEmojiManager: 0,
    ApplicationEmojiManager: 0,
    GuildStickerManager: 0,
    GuildSoundboardSoundManager: 0,
    GuildBanManager: 0,
    GuildInviteManager: 0,
    GuildScheduledEventManager: 0,
    PresenceManager: 0,
    VoiceStateManager: 0,
    StageInstanceManager: 0,
    ThreadManager: 0,
    ThreadMemberManager: 0,
    AutoModerationRuleManager: 0,
    EntitlementManager: 0,
    GuildMemberManager: {
      maxSize: 50,
      keepOverLimit: (member) => member.id === member.client.user?.id,
    },
    UserManager: {
      maxSize: 50,
      keepOverLimit: (user) => user.id === user.client.user?.id,
    },
  }),
  sweepers: {
    ...Options.DefaultSweeperSettings,
    messages: {
      interval: 900, // 15 menit
      lifetime: 600,
    },
    users: {
      interval: 1800, // 30 menit
      filter: () => (user) => user.id !== user.client.user?.id,
    },
    guildMembers: {
      interval: 1800, // 30 menit
      filter: () => (member) => member.id !== member.client.user?.id,
    },
  },
});

// Command registry collection
client.commands = new Collection();

// Initialize database
require('./database/db');

// Load event and command handlers
loadEvents(client);
loadCommands(client);

// Bootstrap bot login
async function start() {
  try {
    validateConfig();
    await client.login(config.token);
  } catch (error) {
    logger.error('Failed to start Discord bot client:', error);
    process.exitCode = 1;
  }
}

start();

module.exports = { client };
