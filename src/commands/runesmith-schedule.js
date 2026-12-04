const { SlashCommandBuilder } = require('discord.js');
const { buildRunesmithScheduleEmbed } = require('../utils/runesmithScheduler');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('runesmith-schedule')
    .setDescription('Check the current and next 5 Wandering Runesmith visits')
    .addBooleanOption((option) =>
      option
        .setName('public')
        .setDescription('Show the schedule publicly in this channel (default: only you)')
        .setRequired(false)
    ),

  async execute(interaction) {
    if (!interaction.inGuild()) {
      return interaction.reply({
        content: 'This command can only be used inside a Discord server.',
        ephemeral: true,
      });
    }

    const embed = buildRunesmithScheduleEmbed();
    if (!embed) {
      return interaction.reply({
        content: '❌ Failed to calculate upcoming Wandering Runesmith visits.',
        ephemeral: true,
      });
    }

    const isPublic = interaction.options.getBoolean('public') ?? false;
    return interaction.reply({ embeds: [embed], ephemeral: !isPublic });
  },
};
