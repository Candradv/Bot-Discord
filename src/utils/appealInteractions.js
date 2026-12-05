const {
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  CheckboxGroupBuilder,
  LabelBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  PermissionFlagsBits,
} = require('discord.js');
const { randomUUID } = require('node:crypto');
const { config } = require('../config');
const db = require('../database/db');
const logger = require('./logger');
const { sendAppealLog } = require('./appealLogger');
const MINIMUM_GEAR_SCORE = 15000;
const pendingPenaltyAppeals = new Map();
const PENDING_PENALTY_APPEAL_TTL_MS = 15 * 60 * 1000;

function createPenaltyHoursModal(token) {
  const penaltyHoursInput = new TextInputBuilder()
    .setCustomId('appeal_input_guild_penalty_hours')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('Enter remaining hours (e.g. 12)')
    .setMinLength(1)
    .setMaxLength(9)
    .setRequired(true);

  return new ModalBuilder()
    .setCustomId(`appeal_modal_penalty_hours_${token}`)
    .setTitle('Guild Penalty Time')
    .addLabelComponents(
      new LabelBuilder()
        .setLabel('Hours remaining on your guild penalty')
        .setDescription('Enter the remaining time as a whole number of hours.')
        .setTextInputComponent(penaltyHoursInput),
    );
}

/**
 * Validasi apakah seorang member memiliki izin Staff/Owner
 */
function isOwnerOrAdmin(member, guild) {
  if (!member) return false;
  if (guild && guild.ownerId === member.id) return true;
  if (member.permissions && member.permissions.has(PermissionFlagsBits.Administrator)) return true;

  return Boolean(config.ownerRoleId && member.roles?.cache?.has(config.ownerRoleId));
}

function isStaff(member, guild) {
  if (isOwnerOrAdmin(member, guild)) return true;
  return Boolean(config.staffRoleId && member?.roles?.cache?.has(config.staffRoleId));
}

function isAppealOwner(interaction) {
  return (
    interaction.guild?.ownerId === interaction.user.id ||
    (config.ownerRoleId && interaction.member?.roles?.cache?.has(config.ownerRoleId))
  );
}

/**
 * Menghitung Member Rating berdasarkan usia akun Discord dan durasi di server
 */
function computeMemberRating(member) {
  if (!member) return 'N/A';

  const now = Date.now();
  // Usia akun dari Discord snowflake
  const accountCreatedAt = Number((BigInt(member.user?.id || member.id) >> 22n) + 1420070400000n);
  const accountAgeDays = Math.floor((now - accountCreatedAt) / 86400000);

  // Durasi bergabung di server
  const joinedAt = member.joinedTimestamp || 0;
  const serverAgeDays = joinedAt ? Math.floor((now - joinedAt) / 86400000) : 0;

  let score = 0;
  if (accountAgeDays > 365) score += 2;
  else if (accountAgeDays > 180) score += 1;

  if (serverAgeDays > 90) score += 2;
  else if (serverAgeDays > 30) score += 1;

  score = Math.min(score, 5);
  const stars = '⭐'.repeat(score) + '☆'.repeat(5 - score);
  return `${stars} (${score}/5) · Account: ${accountAgeDays}d · Server: ${serverAgeDays}d`;
}

/**
 * Membangun Embed pesan Staff/Public sesuai status, voting, dan riwayat warning
 */
function buildStaffEmbed(appeal, voteCounts = null) {
  const votes = voteCounts || db.getVoteCounts(appeal.id);
  const total = votes.total || 0;
  const supportPct = total > 0 ? Math.round((votes.support / total) * 100) : 0;
  const againstPct = total > 0 ? Math.round((votes.against / total) * 100) : 0;
  const warningCount = db.getWarningCount(appeal.id);
  const gearScore = Number.isSafeInteger(appeal.gear_score) ? appeal.gear_score : null;

  let color = 0xf1c40f; // Gold / Pending
  let statusText = '`🔎 Under Review`';

  if (appeal.status === 'APPROVED') {
    color = 0x2ecc71; // Green
    statusText = '`✅ Approved`';
  } else if (appeal.status === 'REJECTED') {
    color = 0xe74c3c; // Red
    statusText = '`❌ Rejected`';
  }

  const robloxName = appeal.roblox_username || appeal.ign || '-';

  const fields = [
    {
      name: '👤 Applicant',
      value: `<@${appeal.user_id}>${appeal.member_rating ? `\nRating: ${appeal.member_rating}` : ''}`,
      inline: true,
    },
    {
      name: '🎮 Roblox Username',
      value: `**${robloxName}**`,
      inline: true,
    },
    {
      name: '⚔️ Gear Score',
      value: gearScore === null
        ? '*Not provided*'
        : `**${gearScore.toLocaleString('en-US')} GS**${gearScore < MINIMUM_GEAR_SCORE ? '\n⚠️ Below the 16,000 GS minimum' : ''}`,
      inline: true,
    },
    {
      name: '📸 Gear Score Proof',
      value: appeal.screenshot_url
        ? '✅ Screenshot received'
        : '⏳ Waiting for screenshot',
      inline: true,
    },
    {
      name: '📌 Application Status',
      value: statusText,
      inline: true,
    },
    {
      name: '🚪 Guild Status',
      value: [
        appeal.guildless_ready
          ? '✅ Guildless for 24 hours and ready to join'
          : '⏳ 24-hour guildless status not confirmed',
        ...(appeal.guild_penalty
          ? [`⚠️ Still under a penalty for leaving the previous guild — **${appeal.guild_penalty_hours} hour${appeal.guild_penalty_hours === 1 ? '' : 's'} remaining**`]
          : []),
      ].join('\n'),
      inline: true,
    },
    {
      name: '📝 Reason for Joining',
      value: (appeal.reason || '-').slice(0, 1024),
      inline: false,
    },
  ];

  // Additional information, if provided
  const extraInfo = appeal.extra_info && appeal.extra_info !== '-' ? appeal.extra_info : null;
  if (extraInfo) {
    fields.push({
      name: '📊 Level / Activity',
      value: extraInfo.slice(0, 1024),
      inline: false,
    });
  }

  if (appeal.roblox_experience) {
    fields.push({
      name: '🕹️ Level / Activity / The Forge Play Schedule',
      value: appeal.roblox_experience.slice(0, 1024),
      inline: false,
    });
  }

  // Community voting with a countdown while under review
  let votingValue =
    `👍 Support: **${votes.support}** (${supportPct}%)  •  👎 Against: **${votes.against}** (${againstPct}%)`;

  if (appeal.status === 'PENDING_REVIEW' && appeal.vote_ends_at) {
    const isVotingOpen = Date.now() < appeal.vote_ends_at;
    const voteEndTs = Math.floor(appeal.vote_ends_at / 1000);
    votingValue += isVotingOpen
      ? `\n⏳ Voting ends <t:${voteEndTs}:R>`
      : `\n🔒 Voting closed <t:${voteEndTs}:R>`;
  }

  fields.push({
    name: '🗳️ Community Voting',
    value: votingValue,
    inline: false,
  });

  // Show warning history, if any
  if (warningCount > 0) {
    fields.push({
      name: '⚠️ Staff Warnings',
      value: `**${warningCount}** warning(s)`,
      inline: false,
    });
  }

  if (appeal.permanent_block) {
    fields.push({
      name: '🛡️ Gear Score Verification',
      value: 'Staff manually verified a mismatch and applied a permanent appeal block at the time of this denial.',
      inline: false,
    });
  }

  // Show reviewer details after a final decision
  if (appeal.status === 'APPROVED' || appeal.status === 'REJECTED') {
    fields.push({
      name: '🛡️ Staff Decision',
      value: `<@${appeal.reviewed_by}> • <t:${Math.floor(appeal.reviewed_at / 1000)}:R>`,
      inline: false,
    });
  }

  // Show rejection reason
  if (appeal.status === 'REJECTED' && appeal.rejection_reason) {
    fields.push({
      name: '📝 Rejection Reason',
      value: appeal.rejection_reason,
      inline: false,
    });
  }

  const embed = new EmbedBuilder()
    .setTitle(`📋 Guild Join Appeal — ${appeal.appeal_code}`)
    .setColor(color)
    .addFields(fields)
    .setFooter({ text: `Guild Join Appeal System • Appeal ID: ${appeal.appeal_code}` })
    .setTimestamp(new Date(appeal.created_at));

  if (appeal.screenshot_url) {
    embed.setImage(appeal.screenshot_url);
  }

  return embed;
}

/**
 * Membangun ActionRows: Row 1 Community Voting, Row 2 Staff Management
 */
function buildAppealActionRows(appealId, voteCounts = null, disabled = false) {
  const votes = voteCounts || db.getVoteCounts(appealId);

  // Row 1: Tombol Voting Publik untuk seluruh member
  const voteRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`appeal_btn_vote_support_${appealId}`)
      .setLabel(`Support (${votes.support})`)
      .setStyle(ButtonStyle.Secondary)
      .setEmoji('👍')
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId(`appeal_btn_vote_against_${appealId}`)
      .setLabel(`Against (${votes.against})`)
      .setStyle(ButtonStyle.Secondary)
      .setEmoji('👎')
      .setDisabled(disabled),
  );

  // Row 2: Tombol Manage khusus Staff
  const staffRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`appeal_btn_manage_${appealId}`)
      .setLabel('Manage')
      .setStyle(ButtonStyle.Secondary)
      .setEmoji('⚙️')
      .setDisabled(disabled),
  );

  return [voteRow, staffRow];
}

async function updateAppealPost(client, appeal, voteCounts, disabled) {
  if (!appeal.channel_id || !appeal.message_id) {
    throw new Error(`Appeal ${appeal.appeal_code} is missing its channel or message ID`);
  }

  const channel = await client.channels.fetch(appeal.channel_id);
  if (!channel || !channel.isTextBased()) {
    throw new Error(`Appeal channel ${appeal.channel_id} is unavailable`);
  }

  const message = await channel.messages.fetch(appeal.message_id);
  return message.edit({
    embeds: [buildStaffEmbed(appeal, voteCounts)],
    components: buildAppealActionRows(appeal.id, voteCounts, disabled),
  });
}

/**
 * Mengirim notifikasi Direct Message ke pemohon sesuai template resmi
 */
async function sendApplicantDm(client, userId, appeal, decision, reason = null) {
  try {
    const user = await client.users.fetch(userId).catch(() => null);
    if (!user) {
      logger.warn(`User Discord ${userId} tidak ditemukan untuk notifikasi DM appeal ${appeal.appeal_code}.`);
      return false;
    }

    const dmEmbed = new EmbedBuilder().setTimestamp();

    if (decision === 'APPROVED') {
      dmEmbed
        .setTitle('JOIN APPEAL APPROVED')
        .setDescription(
          `Congratulations! Your Join Appeal (**${appeal.appeal_code}**) has been approved.\n\n` +
          'Your application has successfully passed the guild review.\n\n' +
          'Please follow all guild rules and contact the staff for further joining instructions.\n\n' +
          'Welcome to the guild!'
        )
        .setColor(0x2ecc71)
        .setFooter({ text: `Appeal ID: ${appeal.appeal_code}` });
    } else {
      dmEmbed
        .setTitle('JOIN APPEAL REJECTED')
        .setDescription(
          `Unfortunately, your Join Appeal (**${appeal.appeal_code}**) has been rejected.\n\n` +
          `**Reason:**\n${reason || 'No specific reason was provided.'}\n\n` +
          'Thank you for your interest in joining our guild.\n\n' +
          'You may contact the staff if you need clarification.' +
          (appeal.permanent_block
            ? '\n\n⛔ Staff verified that your actual Gear Score did not match the value in your application. You are permanently blocked from submitting future appeals.'
            : '')
        )
        .setColor(0xe74c3c)
        .setFooter({ text: `Appeal ID: ${appeal.appeal_code}` });
    }

    await user.send({ embeds: [dmEmbed] });
    logger.info(`Notifikasi DM appeal ${appeal.appeal_code} berhasil dikirim ke ${user.tag} (${userId})`);
    return true;
  } catch (error) {
    logger.warn(
      `Gagal mengirim DM notifikasi appeal ${appeal.appeal_code} ke user ${userId} (DM ditutup/dibatasi): ${error.message}`
    );
    return false;
  }
}

async function sendGearScoreScreenshotDm(client, userId, appeal) {
  try {
    const user = await client.users.fetch(userId).catch(() => null);
    if (!user) return false;

    const dmEmbed = new EmbedBuilder()
      .setTitle('📸 Gear Score Verification')
      .setDescription(
        `Reply to this DM with a **clear screenshot of your current Gear Score** for **${appeal.appeal_code}**.\n\n` +
        'Supported: PNG, JPG, JPEG, WEBP, or GIF.'
      )
      .setColor(0xf1c40f)
      .setFooter({ text: `Appeal ID: ${appeal.appeal_code}` })
      .setTimestamp();

    await user.send({ embeds: [dmEmbed] });
    return true;
  } catch (error) {
    logger.warn(`Gagal mengirim permintaan screenshot Gear Score via DM ke user ${userId}: ${error.message}`);
    return false;
  }
}

async function notifyGuildStatusStaff(interaction, appeal) {
  const guild = interaction.guild;
  if (!guild) {
    logger.warn(`Tidak dapat mengirim notifikasi status guild ${appeal.appeal_code}: guild tidak tersedia.`);
    return 0;
  }

  const hasPenalty = Boolean(appeal.guild_penalty);
  const isReady = Boolean(appeal.guildless_ready);
  const penaltyHours = Number(appeal.guild_penalty_hours);
  const recipientIds = new Set([guild.ownerId, ...config.guildStaffUserIds].filter(Boolean));
  const notificationRoleId = config.guildStaffRoleId || config.staffRoleId;
  if (notificationRoleId) {
    try {
      const members = await guild.members.fetch();
      let roleMemberCount = 0;
      for (const member of members.values()) {
        if (member.roles.cache.has(notificationRoleId)) {
          recipientIds.add(member.id);
          roleMemberCount += 1;
        }
      }
      if (roleMemberCount === 0) {
        logger.warn(
          `Tidak ada anggota dengan role ${notificationRoleId} saat memproses notifikasi ${appeal.appeal_code}.`
        );
      } else {
        logger.info(
          `Menemukan ${roleMemberCount} anggota role ${notificationRoleId} untuk notifikasi ${appeal.appeal_code}.`
        );
      }
    } catch (error) {
      logger.warn(`Gagal mengambil anggota role ${notificationRoleId} untuk notifikasi ${appeal.appeal_code}: ${error.message}`);
    }
  } else {
    logger.warn(`GUILD_STAFF_ROLE_ID/STAFF_ROLE_ID belum diatur untuk notifikasi ${appeal.appeal_code}.`);
  }

  if (recipientIds.size === 0) {
    logger.warn(`Tidak ada ID penerima Owner/Officer untuk notifikasi ${appeal.appeal_code}.`);
    return 0;
  }

  let title = '✅ Applicant Ready to Join';
  let description = `**${appeal.appeal_code}** — <@${appeal.user_id}> has confirmed they have been guildless for at least 24 hours and are ready to join.\n\n` +
    'If the application is approved, they can be invited immediately.';
  let color = 0x2ecc71;

  if (hasPenalty && isReady) {
    title = '⚠️ Applicant Guild Status Update';
    description = `**${appeal.appeal_code}** — <@${appeal.user_id}> is ready to join and reports a penalty for leaving the previous guild.\n\n` +
      `**Penalty remaining:** ${penaltyHours} hour${penaltyHours === 1 ? '' : 's'}\n\n` +
      'Please account for the remaining penalty before scheduling the invitation.';
    color = 0xe67e22;
  } else if (hasPenalty) {
    title = '⚠️ Applicant Under Guild Penalty';
    description = `**${appeal.appeal_code}** — <@${appeal.user_id}> reports a penalty for leaving the previous guild.\n\n` +
      `**Time remaining:** ${penaltyHours} hour${penaltyHours === 1 ? '' : 's'}\n\n` +
      'Please account for the remaining penalty before scheduling the invitation.';
    color = 0xe67e22;
  }

  const dmEmbed = new EmbedBuilder()
    .setTitle(title)
    .setDescription(
      `${description}\n\n` +
      `**Roblox Username:** ${appeal.roblox_username || appeal.ign}\n` +
      `**Gear Score:** ${Number(appeal.gear_score || 0).toLocaleString('en-US')} GS`
    )
    .setColor(color)
    .setFooter({ text: `Guild: ${guild.name} • Appeal ID: ${appeal.appeal_code}` })
    .setTimestamp();

  if (appeal.channel_id && appeal.message_id) {
    dmEmbed.addFields({
      name: '📋 Review Application',
      value: `[Open appeal](https://discord.com/channels/${guild.id}/${appeal.channel_id}/${appeal.message_id})`,
    });
  }

  let delivered = 0;
  for (const userId of recipientIds) {
    let user;
    try {
      user = await interaction.client.users.fetch(userId);
    } catch (error) {
      logger.warn(`Gagal mengambil user Owner/Officer ${userId} untuk notifikasi ${appeal.appeal_code}: ${error.message}`);
      continue;
    }

    try {
      await user.send({ embeds: [dmEmbed] });
      delivered += 1;
    } catch (error) {
      logger.warn(`Gagal DM notifikasi status guild ${appeal.appeal_code} ke ${userId}: ${error.message}`);
    }
  }

  if (delivered === 0) {
    logger.warn(`DM notifikasi status guild ${appeal.appeal_code} gagal dikirim ke semua Owner/Officer.`);
  }

  return delivered;
}

/**
 * Mengirim Warning resmi via DM ke pemohon
 */
async function sendWarningDm(client, userId, warningMessage, staffTag) {
  try {
    const user = await client.users.fetch(userId).catch(() => null);
    if (!user) return false;

    const warnEmbed = new EmbedBuilder()
      .setTitle('📄 Guild Warning')
      .setDescription(
        'You received an official warning from guild staff.\n\n' +
        '**Warning:**\n' +
        `${warningMessage}\n\n` +
        `**Sent by:** ${staffTag}`
      )
      .setColor(0xe67e22)
      .setTimestamp();

    await user.send({ embeds: [warnEmbed] });
    return true;
  } catch (error) {
    logger.warn(`Gagal mengirim DM warning ke user ${userId}: ${error.message}`);
    return false;
  }
}

/**
 * Build the guild appeal form modal.
 */
function createSimplifiedAppealModal() {
  const modal = new ModalBuilder()
    .setCustomId('appeal_modal_form')
    .setTitle('Guild Join Appeal Form');

  const robloxInput = new TextInputBuilder()
    .setCustomId('appeal_input_roblox_username')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('Enter your Roblox username (e.g. Builderman)')
    .setMinLength(3)
    .setMaxLength(50)
    .setRequired(true);

  const gearScoreInput = new TextInputBuilder()
    .setCustomId('appeal_input_gear_score')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('Enter your current GS as a whole number (e.g. 16500)')
    .setMinLength(1)
    .setMaxLength(9)
    .setRequired(true);

  const alasanInput = new TextInputBuilder()
    .setCustomId('appeal_input_alasan')
    .setStyle(TextInputStyle.Paragraph)
    .setPlaceholder('Tell us why you want to join; you may also include your level and activity')
    .setMinLength(10)
    .setMaxLength(500)
    .setRequired(true);

  const robloxExperienceInput = new TextInputBuilder()
    .setCustomId('appeal_input_roblox_experience')
    .setStyle(TextInputStyle.Paragraph)
    .setPlaceholder('Include your level, activity, and how often/how long you play')
    .setMinLength(2)
    .setMaxLength(200)
    .setRequired(true);

  const guildlessReadyInput = new CheckboxGroupBuilder()
    .setCustomId('appeal_input_guildless_ready')
    .setRequired(false)
    .setMinValues(0)
    .setMaxValues(1)
    .setOptions(
      {
        label: 'Yes, I have been guildless for 24 hours and am ready to join',
        value: 'ready',
      },
      {
        label: 'I am still under a penalty for leaving my previous guild',
        value: 'penalty',
      },
    );

  modal.addLabelComponents(
    new LabelBuilder()
      .setLabel('Roblox Username')
      .setTextInputComponent(robloxInput),
    new LabelBuilder()
      .setLabel('Gear Score')
      .setTextInputComponent(gearScoreInput),
    new LabelBuilder()
      .setLabel('Reason for Joining')
      .setTextInputComponent(alasanInput),
    new LabelBuilder()
      .setLabel('Level / activity and play schedule')
      .setTextInputComponent(robloxExperienceInput),
    new LabelBuilder()
      .setLabel('Guild status')
      .setDescription('Choose one status. The penalty option opens a follow-up for remaining hours.')
      .setCheckboxGroupComponent(guildlessReadyInput),
  );

  return modal;
}

/**
 * Handler untuk interaksi Button terkait alur Appeal Pengguna (Rules Agreement)
 */
async function handleAppealButton(interaction) {
  const { customId } = interaction;

  if (customId.startsWith('appeal_btn_penalty_hours_')) {
    const token = customId.slice('appeal_btn_penalty_hours_'.length);
    const pending = pendingPenaltyAppeals.get(token);
    if (!pending || pending.expiresAt <= Date.now()) {
      pendingPenaltyAppeals.delete(token);
      return interaction.reply({
        content: '⏳ This penalty form has expired. Please start your appeal again.',
        ephemeral: true,
      });
    }
    if (pending.userId !== interaction.user.id) {
      return interaction.reply({
        content: '⛔ This penalty form belongs to another applicant.',
        ephemeral: true,
      });
    }

    return interaction.showModal(createPenaltyHoursModal(token));
  }

  // 0. Tombol 'Raid Schedule' pada panel utama
  if (customId === 'appeal_btn_raid_schedule') {
    const scheduleEmbed = new EmbedBuilder()
      .setTitle('⏰ GUILD RAID SCHEDULE')
      .setDescription(
        'Boss Raids take place **four times every day**.\n' +
        'The times below are **automatically converted to your local device time**:\n\n' +
        '• 🌅 **Morning Raid:** <t:1767310200:t>\n' +
        '• ☀️ **Afternoon Raid:** <t:1767331800:t>\n' +
        '• 🌆 **Evening Raid:** <t:1767353400:t>\n' +
        '• 🌙 **Night Raid:** <t:1767357000:t>\n\n' +
        '📌 *Note: The raid schedule remains the same every day regardless of your timezone.*'
      )
      .setColor(0x3498db)
      .setFooter({ text: 'Guild Raid Times • Auto Local Time' });

    return interaction.reply({
      embeds: [scheduleEmbed],
      ephemeral: true,
    });
  }

  if (customId === 'appeal_btn_officer') {
    const officerEmbed = new EmbedBuilder()
      .setTitle('🛡️ Persyaratan Menjadi Officer')
      .setDescription(
        'Ingin bergabung sebagai Officer? Berikut persyaratannya:\n\n' +
        '• Memiliki Gear Score (GS) minimal **30.000**.\n' +
        '• Aktif online setiap hari, kecuali jika ada kendala. Mohon komunikasikan kendala tersebut.\n' +
        '• Mampu berbahasa Indonesia dengan baik.\n' +
        '• Mudah diatur dan bersedia mengikuti arahan.\n' +
        '• Memiliki komunikasi yang baik.'
      )
      .setColor(0x3498db);

    return interaction.reply({
      embeds: [officerEmbed],
      ephemeral: true,
    });
  }

  // 1. Tombol 'Make a Join Appeal' pada panel utama
  if (customId === 'appeal_btn_start') {
    const permanentBlock = db.getPermanentAppealBlockByUser(interaction.user.id);
    if (permanentBlock) {
      return interaction.reply({
        content: '⛔ You are permanently blocked from submitting future appeals because staff verified that your actual Gear Score did not match your submitted value.',
        ephemeral: true,
      });
    }

    const existingActive = db.getActiveAppealByUser(interaction.user.id);
    if (existingActive && !isAppealOwner(interaction)) {
      return interaction.reply({
        content: `⚠️ You already have an active appeal under review (**${existingActive.appeal_code}**). Please wait for the staff decision before submitting another.`,
        ephemeral: true,
      });
    }

    const rulesEmbed = new EmbedBuilder()
      .setTitle('📜 GUILD MEMBERSHIP RULES')
      .setDescription(
        'Please read all guild membership requirements before continuing:\n\n' +
        '**1. Weekly Guild XP**\n' +
        'Members must earn at least 5,000 Guild XP per week. Contact the Owner if you have a problem.\n\n' +
        '**2. Daily Donation**\n' +
        'Members must donate to the guild every day.\n\n' +
        '**3. Guild Raid**\n' +
        'Members are expected to participate in Guild Raids.\n\n' +
        '**4. Boss Raid Schedule**\n' +
        'Boss Raids take place four times a day (automatically converted to your local time):\n' +
        '• <t:1767310200:t> — Morning Raid\n' +
        '• <t:1767331800:t> — Afternoon Raid\n' +
        '• <t:1767353400:t> — Evening Raid\n' +
        '• <t:1767357000:t> — Night Raid\n\n' +
        '**5. Minimum GS Requirement**\n' +
        'Applicants must have at least 16,000 Gear Score (GS). After submitting, reply to the bot DM with a clear screenshot of your current Gear Score.\n\n' +
        '**6. Activity Requirement**\n' +
        'Members must not be inactive for more than 3 consecutive days without notifying the Owner.\n\n' +
        '⛔ **Important:** Staff will manually verify your actual Gear Score. If it does not match the value in your application and your appeal is denied for this mismatch, you will be permanently blocked from submitting future appeals.\n\n' +
        '⚠️ **Do you agree to these requirements and commit to following them?**'
      )
      .setColor(0xf1c40f)
      .setFooter({ text: 'Step 1/2: Guild Rules Agreement' });

    const rulesRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('appeal_btn_rules_agree')
        .setLabel('I Agree & Continue')
        .setStyle(ButtonStyle.Success)
        .setEmoji('✅'),
      new ButtonBuilder()
        .setCustomId('appeal_btn_rules_cancel')
        .setLabel('Cancel')
        .setStyle(ButtonStyle.Secondary)
        .setEmoji('✖️'),
    );

    return interaction.reply({
      embeds: [rulesEmbed],
      components: [rulesRow],
      ephemeral: true,
    });
  }

  // 2. Tombol 'Cancel' pada tahapan Rules
  if (customId === 'appeal_btn_rules_cancel') {
    return interaction.update({
      content: '❌ Application cancelled. You can use the panel to start again at any time.',
      embeds: [],
      components: [],
    });
  }

  // 3. Tombol 'I Agree & Continue' pada tahapan Rules -> Buka Simplified Modal
  if (customId === 'appeal_btn_rules_agree') {
    const permanentBlock = db.getPermanentAppealBlockByUser(interaction.user.id);
    if (permanentBlock) {
      return interaction.reply({
        content: '⛔ You are permanently blocked from submitting future appeals because staff verified that your actual Gear Score did not match your submitted value.',
        ephemeral: true,
      });
    }

    const existingActive = db.getActiveAppealByUser(interaction.user.id);
    if (existingActive && !isAppealOwner(interaction)) {
      return interaction.reply({
        content: `⚠️ You already have an active appeal under review (**${existingActive.appeal_code}**).`,
        ephemeral: true,
      });
    }

    const modal = createSimplifiedAppealModal();
    return interaction.showModal(modal);
  }
}

/**
 * Handler untuk pengiriman Modal Form Appeal
 */
async function handleAppealModal(interaction) {
  if (interaction.customId.startsWith('appeal_modal_penalty_hours_')) {
    await interaction.deferReply({ ephemeral: true });

    const token = interaction.customId.slice('appeal_modal_penalty_hours_'.length);
    const pending = pendingPenaltyAppeals.get(token);
    if (!pending || pending.expiresAt <= Date.now()) {
      pendingPenaltyAppeals.delete(token);
      return interaction.editReply({
        content: '⏳ This penalty form has expired. Please start your appeal again.',
      });
    }
    if (pending.userId !== interaction.user.id) {
      return interaction.editReply({
        content: '⛔ This penalty form belongs to another applicant.',
      });
    }

    const hoursInput = (interaction.fields.getTextInputValue('appeal_input_guild_penalty_hours') || '').trim();
    const parsedHours = /^\d{1,9}$/.test(hoursInput) ? Number(hoursInput) : NaN;
    if (!Number.isSafeInteger(parsedHours) || parsedHours < 1) {
      return interaction.editReply({
        content: '❌ Enter the remaining penalty as a whole number of hours.',
      });
    }

    pendingPenaltyAppeals.delete(token);
    return submitAppeal(interaction, {
      ...pending.formData,
      guildPenaltyHours: parsedHours,
    });
  }

  if (interaction.customId !== 'appeal_modal_form') return;

  await interaction.deferReply({ ephemeral: true });

  const robloxUsername = interaction.fields.getTextInputValue('appeal_input_roblox_username').trim();
  const gearScoreInput = interaction.fields.getTextInputValue('appeal_input_gear_score').trim();
  const alasan = (interaction.fields.getTextInputValue('appeal_input_alasan') || '').trim().slice(0, 500);
  const robloxExperience = interaction.fields.getTextInputValue('appeal_input_roblox_experience').trim().slice(0, 200);
  const guildStatusSelections = typeof interaction.fields.getCheckboxGroup === 'function'
    ? interaction.fields.getCheckboxGroup('appeal_input_guildless_ready')
    : [];
  if (Array.isArray(guildStatusSelections) && guildStatusSelections.length > 1) {
    return interaction.editReply({
      content: '❌ Please select only one guild status option.',
    });
  }
  const guildlessReady = Array.isArray(guildStatusSelections) && guildStatusSelections.includes('ready');
  const guildPenalty = Array.isArray(guildStatusSelections) && guildStatusSelections.includes('penalty');

  if (!/^\d{1,9}$/.test(gearScoreInput) || !Number.isSafeInteger(Number(gearScoreInput))) {
    return interaction.editReply({
      content: '❌ Gear Score must be a whole number between 0 and 999,999,999.',
    });
  }

  const formData = {
    robloxUsername,
    gearScore: Number(gearScoreInput),
    alasan,
    robloxExperience,
    guildlessReady,
    guildPenalty,
    guildPenaltyHours: null,
  };

  if (guildPenalty) {
    const token = randomUUID();
    const expiresAt = Date.now() + PENDING_PENALTY_APPEAL_TTL_MS;
    pendingPenaltyAppeals.set(token, {
      userId: interaction.user.id,
      formData,
      expiresAt,
    });
    const expiryTimer = setTimeout(() => pendingPenaltyAppeals.delete(token), PENDING_PENALTY_APPEAL_TTL_MS);
    expiryTimer.unref();

    const continueButton = new ButtonBuilder()
      .setCustomId(`appeal_btn_penalty_hours_${token}`)
      .setLabel('Enter remaining penalty hours')
      .setStyle(ButtonStyle.Primary);

    return interaction.editReply({
      content: 'You selected that you are still under a guild penalty. Continue to enter how many hours remain.',
      components: [new ActionRowBuilder().addComponents(continueButton)],
    });
  }

  return submitAppeal(interaction, formData);
}

async function submitAppeal(interaction, formData) {
  const {
    robloxUsername,
    gearScore,
    alasan,
    robloxExperience,
    guildlessReady,
    guildPenalty,
    guildPenaltyHours,
  } = formData;

  if (!Number.isSafeInteger(gearScore)) {
    return interaction.editReply({
      content: '❌ Gear Score must be a whole number between 0 and 999,999,999.',
    });
  }

  const permanentBlock = db.getPermanentAppealBlockByUser(interaction.user.id);
  if (permanentBlock) {
    return interaction.editReply({
      content: '⛔ You are permanently blocked from submitting future appeals because staff verified that your actual Gear Score did not match your submitted value.',
    });
  }

  // Prevent multiple active appeals
  const isOwner = isAppealOwner(interaction);
  const existingActive = db.getActiveAppealByUser(interaction.user.id);
  if (existingActive && !isOwner) {
    return interaction.editReply({
      content: `⚠️ You already have an active appeal under review (**${existingActive.appeal_code}**). Please wait for the staff decision before submitting another.`,
    });
  }

  // Two-day cooldown after the latest final decision; Owners bypass this for testing.
  const COOLDOWN_MS = 2 * 24 * 60 * 60 * 1000;
  const latestAppeal = db.getLatestAppealByUser(interaction.user.id);
  if (!isOwner && latestAppeal && latestAppeal.status !== 'PENDING_REVIEW') {
    const cooldownStartsAt = latestAppeal.reviewed_at || latestAppeal.created_at;
    const elapsed = Date.now() - cooldownStartsAt;
    if (elapsed < COOLDOWN_MS) {
      const cooldownEndsAt = Math.floor((cooldownStartsAt + COOLDOWN_MS) / 1000);
      return interaction.editReply({
        content: `⏳ You are on a **2-day cooldown** after your last appeal.\nYou can submit again <t:${cooldownEndsAt}:R> (<t:${cooldownEndsAt}:f>).`,
      });
    }
  }

  // Validasi konfigurasi channel
  const targetChannelId = config.guildAppealChannelId || config.staffChannelId;
  if (!targetChannelId || targetChannelId.trim() === '') {
    logger.error('GUILD_APPEAL_CHANNEL_ID belum dikonfigurasi pada file .env');
    return interaction.editReply({
      content: '⚠️ The appeal channel has not been configured. Please contact the guild staff.',
    });
  }

  let staffChannel = null;
  try {
    staffChannel = await interaction.client.channels.fetch(targetChannelId);
  } catch (fetchError) {
    logger.error(`Gagal mengambil GUILD_APPEAL_CHANNEL_ID (${targetChannelId}):`, fetchError);
  }

  if (!staffChannel || !staffChannel.isTextBased()) {
    return interaction.editReply({
      content: '❌ The appeal channel could not be found or the bot cannot access it.',
    });
  }

  // Hitung member rating
  const memberRating = computeMemberRating(interaction.member);

  // Simpan ke database
  let appeal;
  try {
    appeal = db.createAppeal({
      userId: interaction.user.id,
      userTag: interaction.user.tag,
      robloxUsername,
      gearScore,
      reason: alasan,
      extraInfo: '-',
      robloxExperience,
      rulesAgreed: 1,
      memberRating,
      guildlessReady,
      guildPenalty,
      guildPenaltyHours,
    });
  } catch (dbError) {
    logger.error('Gagal menyimpan appeal ke database SQLite:', dbError);
    return interaction.editReply({
      content: '❌ Your application could not be saved. Please try again later.',
    });
  }

  const initialVotes = { support: 0, against: 0, total: 0 };
  let staffEmbed;
  let actionRows;
  try {
    staffEmbed = buildStaffEmbed(appeal, initialVotes);
    actionRows = buildAppealActionRows(appeal.id, initialVotes, false);
  } catch (embedError) {
    logger.error(`Gagal membuat embed appeal ${appeal.appeal_code}:`, embedError);
    db.deleteUnsentAppeal(appeal.id);
    return interaction.editReply({
      content: '❌ The form contains invalid data. Please check it and submit again.',
    });
  }

  let staffMessage;
  try {
    staffMessage = await staffChannel.send({
      embeds: [staffEmbed],
      components: actionRows,
    });
  } catch (sendError) {
    logger.error(`Gagal mengirim embed appeal ke channel ${staffChannel.id}:`, sendError);
    try {
      db.deleteUnsentAppeal(appeal.id);
    } catch (deleteError) {
      logger.error(`Gagal membersihkan appeal ${appeal.appeal_code} yang belum terkirim:`, deleteError);
    }
    return interaction.editReply({
      content: '⚠️ Your application was not sent to the review channel. Please try again or contact the staff.',
    });
  }

  try {
    db.updateAppealMessage(appeal.id, staffChannel.id, staffMessage.id);
  } catch (trackingError) {
    logger.error(`Pesan appeal terkirim tetapi gagal menyimpan ID pesannya (${appeal.appeal_code}):`, trackingError);
    return interaction.editReply({
      content: '⚠️ Your application was sent, but its delivery status could not be updated. Please contact the staff.',
    });
  }

  logger.info(
    `Appeal ${appeal.appeal_code} (Roblox: ${robloxUsername}) sent to GUILD_APPEAL_CHANNEL_ID (Msg ID: ${staffMessage.id})`
  );

  await sendAppealLog(interaction.client, {
    title: 'New Appeal Submitted',
    color: 0x3498db,
    fields: [
      { name: '📋 Appeal ID', value: appeal.appeal_code, inline: true },
      { name: '👤 Applicant', value: `<@${appeal.user_id}> (${appeal.user_tag})`, inline: true },
      { name: '🎮 Roblox Username', value: robloxUsername, inline: true },
      { name: '⚔️ Gear Score', value: `${gearScore.toLocaleString('en-US')} GS`, inline: true },
      { name: '🕹️ The Forge Play Schedule', value: robloxExperience, inline: true },
      { name: '📝 Reason for Joining', value: alasan.slice(0, 500), inline: false },
    ],
  });

  const gearScoreDmSent = await sendGearScoreScreenshotDm(interaction.client, interaction.user.id, appeal);
  const hasGuildStatusToNotify = guildlessReady || guildPenalty;
  const staffNotifiedCount = hasGuildStatusToNotify
    ? await notifyGuildStatusStaff(interaction, appeal)
    : 0;
  const staffNotificationText = guildPenalty && guildlessReady
    ? '✅ Staff have been notified that you are ready to join and have a guild penalty.'
    : guildPenalty
      ? '✅ Staff have been notified about your remaining guild penalty.'
      : '✅ Staff have been notified that you are ready to join.';

  const userConfirmEmbed = new EmbedBuilder()
    .setTitle('✅ Appeal Submitted Successfully')
    .setDescription(
      `Thank you, **${interaction.user.username}**.\n\n` +
      `**${appeal.appeal_code}** • ${robloxUsername} • ${gearScore.toLocaleString('en-US')} GS\n\n` +
      'Your appeal is under community review.\n\n' +
      (gearScoreDmSent
        ? '📸 Reply to the bot DM with a clear Gear Score screenshot.'
        : '📸 The DM could not be sent. Contact staff and provide a clear Gear Score screenshot.') +
      (hasGuildStatusToNotify
        ? staffNotifiedCount > 0
          ? `\n\n${staffNotificationText}`
          : '\n\n⚠️ Your guild status was recorded, but staff could not be notified by DM. Please contact them directly.'
        : '')
    )
    .setColor(0x2ecc71)
    .setFooter({ text: `Appeal ID: ${appeal.appeal_code}` })
    .setTimestamp();

  return interaction.editReply({
    embeds: [userConfirmEmbed],
  });
}

/**
 * Handler untuk interaksi Button Public Community Voting
 */
async function handleCommunityVoteButton(interaction) {
  const { customId, user } = interaction;

  const isSupport = customId.startsWith('appeal_btn_vote_support_');
  const voteType = isSupport ? 'SUPPORT' : 'AGAINST';
  const appealId = Number(
    customId.replace(isSupport ? 'appeal_btn_vote_support_' : 'appeal_btn_vote_against_', '')
  );

  if (!appealId || isNaN(appealId)) {
    return interaction.reply({
      content: '❌ ID permohonan tidak valid.',
      ephemeral: true,
    });
  }

  const appeal = db.getAppealById(appealId);
  if (!appeal) {
    return interaction.reply({
      content: '❌ Data permohonan tidak ditemukan.',
      ephemeral: true,
    });
  }

  if (appeal.status !== 'PENDING_REVIEW') {
    return interaction.reply({
      content: `⚠️ Voting telah ditutup karena permohonan ini sudah selesai diproses (**${appeal.status}**).`,
      ephemeral: true,
    });
  }

  // Cek apakah periode voting masih terbuka (24 jam)
  if (appeal.vote_ends_at && Date.now() > appeal.vote_ends_at) {
    return interaction.reply({
      content: `🔒 Periode voting untuk permohonan ini telah berakhir. Keputusan akhir ada di tangan Staff.`,
      ephemeral: true,
    });
  }

  await interaction.deferUpdate();

  const voteResult = db.castVote(appealId, user.id, voteType);
  const updatedVotes = db.getVoteCounts(appealId);

  await interaction.editReply({
    embeds: [buildStaffEmbed(appeal, updatedVotes)],
    components: buildAppealActionRows(appealId, updatedVotes, false),
  });

  let feedback = '';
  if (!voteResult.changed) {
    feedback = `ℹ️ Anda sudah memberikan vote **${voteType === 'SUPPORT' ? '👍 Support' : '👎 Against'}** pada permohonan ini.`;
  } else if (voteResult.previousVote) {
    feedback = `🔄 Pilihan vote Anda pada permohonan **${appeal.appeal_code}** berhasil diubah menjadi **${voteType === 'SUPPORT' ? '👍 Support' : '👎 Against'}**.`;
  } else {
    feedback = `✅ Vote Anda pada permohonan **${appeal.appeal_code}** berhasil dicatat: **${voteType === 'SUPPORT' ? '👍 Support' : '👎 Against'}**.`;
  }

  logger.info(
    `[COMMUNITY VOTE] User ${user.tag} (${user.id}) voted ${voteType} on appeal ${appeal.appeal_code} (Support: ${updatedVotes.support}, Against: ${updatedVotes.against})`
  );

  return interaction.followUp({
    content: feedback,
    ephemeral: true,
  });
}

/**
 * Handler untuk tombol Manage dan aksi staff pada pesan appeal lama
 */
async function handleStaffReviewButton(interaction) {
  const { customId, member, guild, user } = interaction;
  const isStatusMenu = customId.startsWith('appeal_select_status_');

  // 1. Validasi Izin Staff (Khusus Staff / Owner / Admin)
  if (!isStaff(member, guild)) {
    return interaction.reply({
      content: '⛔ Anda tidak memiliki izin untuk mengambil tindakan resmi pada permohonan ini.',
      ephemeral: true,
    });
  }

  // Parse customId
  let action = '';
  let appealId = null;

  if (customId.startsWith('appeal_btn_manage_')) {
    action = 'MANAGE';
    appealId = Number(customId.replace('appeal_btn_manage_', ''));
  } else if (isStatusMenu) {
    action = interaction.values?.[0];
    appealId = Number(customId.replace('appeal_select_status_', ''));
  } else if (customId.startsWith('appeal_btn_approve_')) {
    action = 'APPROVE';
    appealId = Number(customId.replace('appeal_btn_approve_', ''));
  } else if (customId.startsWith('appeal_btn_reject_mismatch_')) {
    action = 'REJECT_MISMATCH';
    appealId = Number(customId.replace('appeal_btn_reject_mismatch_', ''));
  } else if (customId.startsWith('appeal_btn_reject_other_')) {
    action = 'REJECT_OTHER';
    appealId = Number(customId.replace('appeal_btn_reject_other_', ''));
  } else if (customId.startsWith('appeal_btn_reject_')) {
    action = 'REJECT';
    appealId = Number(customId.replace('appeal_btn_reject_', ''));
  } else if (customId.startsWith('appeal_btn_warn_')) {
    action = 'WARN';
    appealId = Number(customId.replace('appeal_btn_warn_', ''));
  }

  if (!appealId || isNaN(appealId)) {
    return interaction.reply({
      content: '❌ ID permohonan tidak valid.',
      ephemeral: true,
    });
  }

  const appeal = db.getAppealById(appealId);
  if (!appeal) {
    return interaction.reply({
      content: '❌ Data permohonan tidak ditemukan di database.',
      ephemeral: true,
    });
  }

  if (!['MANAGE', 'UNDER_REVIEW', 'APPROVE', 'REJECT', 'REJECT_MISMATCH', 'REJECT_OTHER', 'WARN'].includes(action)) {
    return interaction.reply({
      content: '❌ Aksi pengelolaan status tidak valid.',
      ephemeral: true,
    });
  }

  // Warning maupun Keputusan tidak boleh dilakukan jika appeal sudah selesai
  if (appeal.status !== 'PENDING_REVIEW') {
    return interaction.reply({
      content: `⚠️ Tindakan tidak dapat dilakukan karena permohonan ini sudah berstatus **${appeal.status}** oleh <@${appeal.reviewed_by}>.`,
      ephemeral: true,
    });
  }

  if (action === 'MANAGE') {
    const statusMenu = new StringSelectMenuBuilder()
      .setCustomId(`appeal_select_status_${appealId}`)
      .setPlaceholder('Pilih status pengajuan')
      .addOptions(
        { label: 'Under Review', value: 'UNDER_REVIEW', description: 'Pengajuan masih ditinjau staff' },
        { label: 'Approve', value: 'APPROVE', description: 'Setujui pengajuan secara final' },
        { label: 'Denied', value: 'REJECT', description: 'Tolak pengajuan secara final' },
      );

    return interaction.reply({
      content: `Kelola status **${appeal.appeal_code}**. Status final tidak dapat diubah.`,
      components: [new ActionRowBuilder().addComponents(statusMenu)],
      ephemeral: true,
    });
  }

  if (action === 'UNDER_REVIEW') {
    return interaction.update({
      content: `🔎 **${appeal.appeal_code}** tetap berstatus **Under Review**.`,
      components: [],
    });
  }

  // 2. Aksi APPROVE
  if (action === 'APPROVE') {
    await interaction.deferUpdate();

    const reviewResult = db.reviewAppeal(appealId, 'APPROVED', user.id);
    if (!reviewResult.success) {
      const response = {
        content: `⚠️ Permohonan ini baru saja diproses oleh staff lain dengan status **${reviewResult.appeal?.status}**.`,
        components: [],
      };
      return isStatusMenu ? interaction.editReply(response) : interaction.followUp({ ...response, ephemeral: true });
    }

    const updatedAppeal = reviewResult.appeal;
    const finalVotes = db.getVoteCounts(appealId);

    if (isStatusMenu) {
      try {
        await updateAppealPost(interaction.client, updatedAppeal, finalVotes, true);
      } catch (editError) {
        logger.error(`Gagal memperbarui pesan appeal ${updatedAppeal.appeal_code} setelah disetujui:`, editError);
      }
    } else {
      await interaction.editReply({
        embeds: [buildStaffEmbed(updatedAppeal, finalVotes)],
        components: buildAppealActionRows(appealId, finalVotes, true),
      });
    }

    logger.info(
      `[STAFF DECISION] Appeal ${updatedAppeal.appeal_code} APPROVED by ${user.tag} (${user.id})`
    );

    const dmSentApprove = await sendApplicantDm(interaction.client, updatedAppeal.user_id, updatedAppeal, 'APPROVED');

    // Audit log
    await sendAppealLog(interaction.client, {
      title: '✅ Appeal Disetujui',
      color: 0x2ecc71,
      fields: [
        { name: '📋 Appeal ID', value: updatedAppeal.appeal_code, inline: true },
        { name: '🎮 Roblox', value: updatedAppeal.roblox_username || updatedAppeal.ign || '-', inline: true },
        { name: '👤 Pengaju', value: `<@${updatedAppeal.user_id}>`, inline: true },
        { name: '🛡️ Disetujui Oleh', value: `<@${user.id}> (${user.tag})`, inline: false },
        { name: '📩 DM Notifikasi', value: dmSentApprove ? '✅ Terkirim' : '❌ Gagal (DM tertutup)', inline: false },
      ],
    });

    const response = {
      content: `✅ Permohonan **${updatedAppeal.appeal_code}** (${updatedAppeal.roblox_username || updatedAppeal.ign}) berhasil disetujui secara resmi.`,
      components: [],
    };
    return isStatusMenu ? interaction.editReply(response) : interaction.followUp({ ...response, ephemeral: true });
  }

  // 3. Aksi REJECT: Staff memilih apakah penolakan berdasarkan mismatch GS yang sudah diverifikasi
  if (action === 'REJECT') {
    const verificationRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`appeal_btn_reject_mismatch_${appealId}`)
        .setLabel('Verified GS mismatch — permanent block')
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(`appeal_btn_reject_other_${appealId}`)
        .setLabel('Other denial — no permanent block')
        .setStyle(ButtonStyle.Secondary),
    );
    const verificationPrompt = {
      content:
        `Compare the submitted Gear Score (**${appeal.gear_score ?? 'Not provided'} GS**) with the member's actual in-game GS. ` +
        'Select a mismatch only after manually verifying it.',
      components: [verificationRow],
    };

    return isStatusMenu
      ? interaction.update(verificationPrompt)
      : interaction.reply({ ...verificationPrompt, ephemeral: true });
  }

  // 4. Open the denial-reason modal after the staff selects a verified outcome.
  if (action === 'REJECT_MISMATCH' || action === 'REJECT_OTHER') {
    const outcome = action === 'REJECT_MISMATCH' ? 'mismatch' : 'other';
    const rejectModal = new ModalBuilder()
      .setCustomId(`appeal_modal_reject_${appealId}_${outcome}`)
      .setTitle(`Deny Appeal ${appeal.appeal_code}`);

    const reasonInput = new TextInputBuilder()
      .setCustomId('appeal_input_reject_reason')
      .setLabel('Reason for Denial')
      .setStyle(TextInputStyle.Paragraph)
      .setPlaceholder('Explain the denial. Permanent block applies only to a manually verified GS mismatch.')
      .setMinLength(5)
      .setMaxLength(1000)
      .setRequired(true);

    rejectModal.addComponents(new ActionRowBuilder().addComponents(reasonInput));
    return interaction.showModal(rejectModal);
  }

  // 4. Aksi SEND WARNING: Tampilkan Modal Input Pesan Warning
  if (action === 'WARN') {
    const warnModal = new ModalBuilder()
      .setCustomId(`appeal_modal_warn_${appealId}`)
      .setTitle(`Send Warning — ${appeal.appeal_code}`);

    const warnInput = new TextInputBuilder()
      .setCustomId('appeal_input_warn_message')
      .setLabel('Warning Message')
      .setStyle(TextInputStyle.Paragraph)
      .setPlaceholder('Write the official warning that will be sent via DM...')
      .setMinLength(5)
      .setMaxLength(1000)
      .setRequired(true);

    warnModal.addComponents(new ActionRowBuilder().addComponents(warnInput));
    return interaction.showModal(warnModal);
  }
}

/**
 * Handler untuk pengiriman Modal Reject oleh Staff
 */
async function handleStaffRejectModal(interaction) {
  const { customId, member, guild, user } = interaction;

  if (!isStaff(member, guild)) {
    return interaction.reply({
      content: '⛔ Anda tidak memiliki izin untuk meninjau permohonan ini.',
      ephemeral: true,
    });
  }

  await interaction.deferReply({ ephemeral: true });

  const modalMatch = customId.match(/^appeal_modal_reject_(\d+)(?:_(mismatch|other))?$/);
  const appealId = Number(modalMatch?.[1]);
  const rejectionReason = interaction.fields.getTextInputValue('appeal_input_reject_reason');

  if (!appealId || isNaN(appealId)) {
    return interaction.editReply({ content: '❌ ID permohonan tidak valid.' });
  }

  const appeal = db.getAppealById(appealId);
  if (!appeal) {
    return interaction.editReply({ content: '❌ Appeal data could not be found.' });
  }

  const permanentlyBlock = modalMatch?.[2] === 'mismatch';
  const reviewResult = db.reviewAppeal(appealId, 'REJECTED', user.id, rejectionReason, permanentlyBlock);
  if (!reviewResult.success) {
    return interaction.editReply({
      content: `⚠️ Permohonan ini sudah diproses sebelumnya dengan status **${reviewResult.appeal?.status}** oleh <@${reviewResult.appeal?.reviewed_by}>.`,
    });
  }

  const updatedAppeal = reviewResult.appeal;
  const finalVotes = db.getVoteCounts(appealId);

  if (updatedAppeal.channel_id && updatedAppeal.message_id) {
    try {
      const channel = await interaction.client.channels.fetch(updatedAppeal.channel_id);
      if (channel && channel.isTextBased()) {
        const staffMsg = await channel.messages.fetch(updatedAppeal.message_id).catch(() => null);
        if (staffMsg) {
          await staffMsg.edit({
            embeds: [buildStaffEmbed(updatedAppeal, finalVotes)],
            components: buildAppealActionRows(appealId, finalVotes, true),
          });
        }
      }
    } catch (msgErr) {
      logger.error(`Gagal memperbarui pesan embed appeal ${updatedAppeal.appeal_code}:`, msgErr);
    }
  }

  logger.info(
    `[STAFF DECISION] Appeal ${updatedAppeal.appeal_code} REJECTED by ${user.tag} (${user.id}) - Alasan: ${rejectionReason}`
  );

  const dmSentReject = await sendApplicantDm(interaction.client, updatedAppeal.user_id, updatedAppeal, 'REJECTED', rejectionReason);

  // Audit log
  await sendAppealLog(interaction.client, {
    title: '❌ Appeal Denied',
    color: 0xe74c3c,
    fields: [
      { name: '📋 Appeal ID', value: updatedAppeal.appeal_code, inline: true },
      { name: '🎮 Roblox', value: updatedAppeal.roblox_username || updatedAppeal.ign || '-', inline: true },
      { name: '⚔️ Gear Score', value: `${updatedAppeal.gear_score ?? 'Not provided'} GS`, inline: true },
      { name: '👤 Applicant', value: `<@${updatedAppeal.user_id}>`, inline: true },
      { name: '🛡️ Denied By', value: `<@${user.id}> (${user.tag})`, inline: false },
      { name: '📝 Reason for Denial', value: rejectionReason, inline: false },
      { name: '⛔ Future Appeals', value: updatedAppeal.permanent_block ? 'Permanently blocked' : 'Not blocked', inline: true },
      { name: '📩 DM Status', value: dmSentReject ? '✅ Sent' : '❌ Failed (DMs closed)', inline: false },
    ],
  });

  return interaction.editReply({
    content: updatedAppeal.permanent_block
      ? `❌ Appeal **${updatedAppeal.appeal_code}** denied. Staff verified that the actual GS did not match the submitted value, so this user is permanently blocked from submitting future appeals.`
      : `❌ Appeal **${updatedAppeal.appeal_code}** (${updatedAppeal.roblox_username || updatedAppeal.ign}) has been denied.`,
  });
}

/**
 * Handler untuk pengiriman Modal Send Warning oleh Staff
 */
async function handleStaffWarnModal(interaction) {
  const { customId, member, guild, user } = interaction;

  if (!isStaff(member, guild)) {
    return interaction.reply({
      content: '⛔ Anda tidak memiliki izin untuk memberikan warning.',
      ephemeral: true,
    });
  }

  await interaction.deferReply({ ephemeral: true });

  const appealId = Number(customId.replace('appeal_modal_warn_', ''));
  const warningMessage = interaction.fields.getTextInputValue('appeal_input_warn_message');

  if (!appealId || isNaN(appealId)) {
    return interaction.editReply({ content: '❌ ID permohonan tidak valid.' });
  }

  const appeal = db.getAppealById(appealId);
  if (!appeal) {
    return interaction.editReply({ content: '❌ Data permohonan tidak ditemukan.' });
  }

  if (appeal.status !== 'PENDING_REVIEW') {
    return interaction.editReply({
      content: `⚠️ Warning tidak dapat dikirim karena permohonan ini sudah berstatus **${appeal.status}**.`,
    });
  }

  // Kirim Warning via DM
  const dmSent = await sendWarningDm(interaction.client, appeal.user_id, warningMessage, user.tag);
  const deliveryStatus = dmSent ? 'SENT' : 'DELIVERY_FAILED';

  // Simpan riwayat warning ke SQLite
  db.addWarning(appealId, appeal.user_id, warningMessage, user.id, deliveryStatus);

  // Audit log
  await sendAppealLog(interaction.client, {
    title: '⚠️ Warning Dikirim ke Pemohon',
    color: 0xe67e22,
    fields: [
      { name: '📋 Appeal ID', value: appeal.appeal_code, inline: true },
      { name: '👤 Pengaju', value: `<@${appeal.user_id}>`, inline: true },
      { name: '🛡️ Dikirim Oleh', value: `<@${user.id}> (${user.tag})`, inline: false },
      { name: '📝 Pesan Warning', value: warningMessage, inline: false },
      { name: '📩 DM Status', value: dmSent ? '✅ Terkirim' : '❌ Gagal (DM tertutup)', inline: false },
    ],
  });

  if (!dmSent) {
    logger.warn(`Warning untuk appeal ${appeal.appeal_code} gagal dikirim via DM ke user ${appeal.user_id}.`);
    return interaction.editReply({
      content: `⚠️ Pesan peringatan dicatat di database, namun **gagal dikirimkan ke pemohon via DM** (Direct Messages ditutup/diblokir).`,
    });
  }

  // Perbarui embed di STAFF_CHANNEL_ID agar jumlah warning ter-update
  if (appeal.channel_id && appeal.message_id) {
    try {
      const channel = await interaction.client.channels.fetch(appeal.channel_id);
      if (channel && channel.isTextBased()) {
        const staffMsg = await channel.messages.fetch(appeal.message_id).catch(() => null);
        if (staffMsg) {
          const votes = db.getVoteCounts(appealId);
          await staffMsg.edit({
            embeds: [buildStaffEmbed(appeal, votes)],
            components: buildAppealActionRows(appealId, votes, false),
          });
        }
      }
    } catch (err) {
      logger.error(`Gagal mengupdate embed setelah warning dikirim:`, err);
    }
  }

  logger.info(
    `[STAFF WARNING] Appeal ${appeal.appeal_code} received warning from ${user.tag} (${user.id}): "${warningMessage}"`
  );

  return interaction.editReply({
    content: `⚠️ Warning resmi berhasil dikirim ke <@${appeal.user_id}> via DM. (Status permohonan tetap Under Review).`,
  });
}

module.exports = {
  createSimplifiedAppealModal,
  isOwnerOrAdmin,
  handleAppealButton,
  handleAppealModal,
  handleCommunityVoteButton,
  handleStaffReviewButton,
  handleStaffRejectModal,
  handleStaffWarnModal,
  buildStaffEmbed,
  buildAppealActionRows,
  isStaff,
  sendApplicantDm,
  sendGearScoreScreenshotDm,
  notifyGuildStatusStaff,
  notifyReadyGuildStaff: notifyGuildStatusStaff,
  sendWarningDm,
};
