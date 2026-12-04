const { SlashCommandBuilder, EmbedBuilder, ChannelType } = require('discord.js');
const { config } = require('../config');
const { isStaff } = require('../utils/appealInteractions');
const {
  RUNESMITH_SCHEDULE,
  getUpcomingVisits,
  sendRunesmithNotification,
  refreshRunesmithSticky,
  disableRunesmithSticky,
} = require('../utils/runesmithScheduler');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('runesmith')
    .setDescription('Wandering Runesmith schedule and notification tools')
    .addSubcommand((sub) =>
      sub
        .setName('schedule')
        .setDescription('Check the current and next 5 Wandering Runesmith visits')
    )
    .addSubcommand((sub) =>
      sub
        .setName('test')
        .setDescription('Send a test Wandering Runesmith notification (Staff/Owner only)')
        .addIntegerOption((option) =>
          option
            .setName('minutes')
            .setDescription('Select the notification type to simulate')
            .setRequired(false)
            .addChoices(
              { name: '5 Minutes Before', value: 5 },
              { name: '0 Minutes (Here Now)', value: 0 },
            )
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('panel')
        .setDescription('Place or disable the sticky Get Role button panel (Staff/Owner only)')
        .addChannelOption((option) =>
          option
            .setName('channel')
            .setDescription('Target channel for the sticky Get Role button (default: current channel)')
            .setRequired(false)
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        )
        .addBooleanOption((option) =>
          option
            .setName('off')
            .setDescription('Disable the sticky panel and remove it from chat')
            .setRequired(false)
        )
    ),

  async execute(interaction, client) {
    if (!interaction.inGuild()) {
      return interaction.reply({
        content: 'This command can only be used inside a Discord server.',
        ephemeral: true,
      });
    }

    const subcommand = interaction.options.getSubcommand();

    if (subcommand === 'schedule') {
      const visits = getUpcomingVisits(5);
      if (visits.length === 0) {
        return interaction.reply({
          content: '❌ Failed to calculate upcoming Wandering Runesmith visits.',
          ephemeral: true,
        });
      }

      const [first, ...rest] = visits;
      const statusLine = first.active
        ? `✦ **Here now!** Leaves <t:${first.end}:t> (<t:${first.end}:R>)`
        : `🔮 **Next visit:** <t:${first.start}:t> – <t:${first.end}:t> (<t:${first.start}:R>)`;

      const upcomingLines = [
        `1. <t:${first.start}:f> – <t:${first.end}:t> ${first.active ? '`(ACTIVE NOW)`' : `(<t:${first.start}:R>)`}`,
        ...rest.map((visit, idx) => `${idx + 2}. <t:${visit.start}:f> (<t:${visit.start}:R>)`),
      ];

      const embed = new EmbedBuilder()
        .setTitle('🔮 Wandering Runesmith Schedule')
        .setColor(first.active ? 0x9b59b6 : 0x3498db)
        .setDescription(
          `${statusLine}\n\n` +
          `📅 **Upcoming Visits (Auto Local Time):**\n` +
          upcomingLines.join('\n')
        )
        .addFields({
          name: '🔔 Automatic Notifications',
          value: config.runesmithChannelId
            ? `Active in <#${config.runesmithChannelId}> (**5 minutes before** & **when he appears**)`
            : '⚠️ Notifier channel is not configured yet (`RUNESMITH_CHANNEL_ID` / `RAID_REMINDER_CHANNEL_ID`).',
          inline: false,
        })
        .setFooter({ text: 'Synced with theforge.gg/runesmith • Stays 15 minutes per visit' })
        .setTimestamp();

      return interaction.reply({ embeds: [embed], ephemeral: true });
    }

    if (subcommand === 'test') {
      if (!isStaff(interaction.member, interaction.guild)) {
        return interaction.reply({
          content: '⛔ You do not have permission to run this test command.',
          ephemeral: true,
        });
      }

      await interaction.deferReply({ ephemeral: true });

      const minutesBefore = interaction.options.getInteger('minutes') ?? 5;
      const nowSec = Math.floor(Date.now() / 1000);
      const simulatedStart = nowSec + minutesBefore * 60;
      const simulatedVisit = {
        id: 0,
        start: simulatedStart,
        end: simulatedStart + RUNESMITH_SCHEDULE.staySeconds,
      };
      const nextVisits = getUpcomingVisits(2);
      const nextVisit = nextVisits[0] || null;

      const success = await sendRunesmithNotification(client, {
        visit: simulatedVisit,
        minutesBefore,
        nextVisit,
        isTest: true,
      });

      if (success) {
        const mentionText = config.runesmithRoleId ? `<@&${config.runesmithRoleId}>` : '@everyone';
        return interaction.editReply({
          content:
            `✅ **Runesmith test notification sent!**\n\n` +
            `• **Type:** ${minutesBefore === 0 ? 'Here Now (0m)' : '5 Minutes Before'}\n` +
            `• **Target Channel:** <#${config.runesmithChannelId}>\n` +
            `• **Role Tag:** ${mentionText}`,
        });
      }

      return interaction.editReply({
        content: `❌ Failed to send test notification. Verify that the bot has permission to send messages in <#${config.runesmithChannelId}>.`,
      });
    }

    if (subcommand === 'panel') {
      if (!isStaff(interaction.member, interaction.guild)) {
        return interaction.reply({
          content: '⛔ You do not have permission to manage the Runesmith role panel.',
          ephemeral: true,
        });
      }

      await interaction.deferReply({ ephemeral: true });

      const turnOff = interaction.options.getBoolean('off') ?? false;
      if (turnOff) {
        await disableRunesmithSticky(client);
        return interaction.editReply({
          content: '✅ Sticky Runesmith Get Role panel has been disabled and removed.',
        });
      }

      const targetChannel = interaction.options.getChannel('channel') || interaction.channel;
      if (!targetChannel || !targetChannel.isTextBased()) {
        return interaction.editReply({
          content: '❌ Target channel is not a valid text channel.',
        });
      }

      const postedId = await refreshRunesmithSticky(client, targetChannel.id);
      if (!postedId) {
        return interaction.editReply({
          content: `❌ Failed to post sticky Get Role panel in ${targetChannel}. Check bot permissions (\`View Channel\`, \`Send Messages\`, \`Embed Links\`).`,
        });
      }

      return interaction.editReply({
        content:
          `✅ **Sticky Runesmith Get Role panel is active in ${targetChannel}!**\n` +
          `• Role: ${config.runesmithRoleId ? `<@&${config.runesmithRoleId}>` : 'Not set'}\n` +
          '• Whenever new messages arrive in that channel, the bot automatically moves the button to the bottom so it never gets buried.',
      });
    }
  },
};
