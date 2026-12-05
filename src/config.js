require('dotenv').config();

const config = {
  token: process.env.DISCORD_TOKEN,
  clientId: process.env.CLIENT_ID,
  guildId: process.env.GUILD_ID,
  ownerRoleId: process.env.OWNER_ROLE_ID,
  staffRoleId: process.env.STAFF_ROLE_ID,
  guildStaffRoleId: process.env.GUILD_STAFF_ROLE_ID || process.env.STAFF_ROLE_ID,
  guildStaffUserIds: (process.env.GUILD_STAFF_USER_IDS || '')
    .split(',')
    .map((userId) => userId.trim())
    .filter(Boolean),
  // Channel IDs (Format Revisi)
  joinAppealChannelId: process.env.JOIN_APPEAL_CHANNEL_ID || process.env.APPEAL_CHANNEL_ID,
  guildAppealChannelId: process.env.GUILD_APPEAL_CHANNEL_ID || process.env.STAFF_CHANNEL_ID,
  appealLogChannelId: process.env.APPEAL_LOG_CHANNEL_ID,
  // Raid Reminder
  raidReminderChannelId: process.env.RAID_REMINDER_CHANNEL_ID,
  raidReminderRoleId: process.env.RAID_REMINDER_ROLE_ID,
  // Wandering Runesmith Notifier
  runesmithChannelId: process.env.RUNESMITH_CHANNEL_ID || '1578364729737609246',
  runesmithRoleId: process.env.RUNESMITH_ROLE_ID || '1578361191288537108',
  // Backwards compatibility aliases
  appealChannelId: process.env.JOIN_APPEAL_CHANNEL_ID || process.env.APPEAL_CHANNEL_ID,
  staffChannelId: process.env.GUILD_APPEAL_CHANNEL_ID || process.env.STAFF_CHANNEL_ID,
};

function validateConfig({
  requireClientId = false,
  requireGuildId = false,
  requireOwnerRoleId = false,
  requireJoinAppealChannelId = false,
  requireGuildAppealChannelId = false,
  requireAppealLogChannelId = false,
} = {}) {
  const missing = [];

  if (!config.token || config.token.trim() === '') {
    missing.push('DISCORD_TOKEN');
  }
  if (requireClientId && (!config.clientId || config.clientId.trim() === '')) {
    missing.push('CLIENT_ID');
  }
  if (requireGuildId && (!config.guildId || config.guildId.trim() === '')) {
    missing.push('GUILD_ID');
  }
  if (requireOwnerRoleId && (!config.ownerRoleId || config.ownerRoleId.trim() === '')) {
    missing.push('OWNER_ROLE_ID');
  }
  if (requireJoinAppealChannelId && (!config.joinAppealChannelId || config.joinAppealChannelId.trim() === '')) {
    missing.push('JOIN_APPEAL_CHANNEL_ID');
  }
  if (requireGuildAppealChannelId && (!config.guildAppealChannelId || config.guildAppealChannelId.trim() === '')) {
    missing.push('GUILD_APPEAL_CHANNEL_ID');
  }
  if (requireAppealLogChannelId && (!config.appealLogChannelId || config.appealLogChannelId.trim() === '')) {
    missing.push('APPEAL_LOG_CHANNEL_ID');
  }

  if (missing.length > 0) {
    throw new Error(`Missing required environment variable(s) in .env: ${missing.join(', ')}`);
  }

  return true;
}

module.exports = {
  config,
  validateConfig,
};
