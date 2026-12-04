const {
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionFlagsBits,
} = require('discord.js');
const { config } = require('../config');
const db = require('../database/db');
const logger = require('./logger');

const RUNESMITH_ROLE_BUTTON_ID = 'runesmith_btn_toggle_role';
const RUNESMITH_SCHEDULE_BUTTON_ID = 'runesmith_btn_schedule';
const RUNESMITH_STICKY_KEY = 'runesmith_role';
const STICKY_DISABLED_CHANNEL = 'DISABLED';

// Konstanta jadwal Wandering Runesmith (sesuai tracker theforge.gg/runesmith)
const RUNESMITH_SCHEDULE = {
  blockSeconds: 10800, // Siklus tiap 3 jam
  jitterSeconds: 3600, // Variasi menit dalam window 1 jam pertama tiap blok
  staySeconds: 900,    // Durasi aktif 15 menit
  seed: 7319,
};

// Notifikasi dikirim 5 menit sebelum muncul dan tepat saat muncul
const REMINDER_MINUTES = [5, 0];

// Menyimpan key notifikasi yang sudah terkirim agar tidak duplikat
const sentAlerts = new Set();

/**
 * Menghasilkan nilai pseudo-random deterministik [0, 1) untuk block tertentu
 */
function hashBlock(blockId) {
  const raw = 43758.5453 * Math.sin(12.9898 * blockId + 78.233 * RUNESMITH_SCHEDULE.seed);
  return raw - Math.floor(raw);
}

/**
 * Menghitung waktu mulai dan selesai (Unix detik) untuk sebuah block 3 jam
 */
function getVisitForBlock(blockId) {
  const start =
    blockId * RUNESMITH_SCHEDULE.blockSeconds +
    Math.floor(hashBlock(blockId) * RUNESMITH_SCHEDULE.jitterSeconds);
  const end = start + RUNESMITH_SCHEDULE.staySeconds;
  return { id: blockId, start, end };
}

/**
 * Mengambil daftar kemunculan Wandering Runesmith yang sedang aktif atau akan datang
 */
function getUpcomingVisits(count = 5, nowMs = Date.now()) {
  const nowSec = nowMs / 1000;
  const visits = [];
  let cursor = nowSec;

  while (visits.length < count) {
    const baseBlock = Math.floor(cursor / RUNESMITH_SCHEDULE.blockSeconds);
    let found = null;

    for (const candidateBlock of [baseBlock, baseBlock + 1]) {
      const visit = getVisitForBlock(candidateBlock);
      if (cursor < visit.end) {
        found = {
          ...visit,
          active: visit.start <= nowSec && nowSec < visit.end,
        };
        break;
      }
    }

    if (!found) break;
    visits.push(found);
    cursor = found.end;
  }

  return visits;
}

/**
 * Membangun Discord Embed notifikasi Wandering Runesmith
 */
function buildRunesmithNotificationEmbed({ visit, minutesBefore, nextVisit = null, isTest = false }) {
  const isArrived = minutesBefore === 0;
  const title = isArrived
    ? '✦ [HERE NOW] WANDERING RUNESMITH HAS APPEARED!'
    : '🔮 [5 MINUTES LEFT] WANDERING RUNESMITH ARRIVING SOON!';
  const color = isArrived ? 0x9b59b6 : 0xe67e22;
  const statusDesc = isArrived
    ? 'The **Wandering Runesmith** has appeared near the forge! Reroll your rune values or traits for gold before he leaves.'
    : 'The **Wandering Runesmith** will appear near the forge in **5 minutes**! Prepare your gold and runes.';

  const descriptionLines = [
    statusDesc,
    '',
    `📌 **${isArrived ? 'Arrived' : 'Arrival Time'}:** <t:${visit.start}:t> (<t:${visit.start}:R>)`,
    `⏳ **Leaves:** <t:${visit.end}:t> (<t:${visit.end}:R>)`,
  ];

  if (nextVisit) {
    descriptionLines.push(`⏭️ **Next Visit After This:** <t:${nextVisit.start}:t> (<t:${nextVisit.start}:R>)`);
  }

  const embed = new EmbedBuilder()
    .setTitle(isTest ? `🧪 [TEST] ${title}` : title)
    .setColor(color)
    .setDescription(descriptionLines.join('\n'))
    .addFields({
      name: '🛠️ Wandering Runesmith Info',
      value:
        '• Appears once every ~3 hours and stays for **15 minutes**\n' +
        '• Rerolls **Rune Values** or **Rune Traits** (Traits cost 2x) for gold\n' +
        '• [Open Tracker & Calculator](https://www.theforge.gg/runesmith)',
      inline: false,
    })
    .setFooter({
      text: isTest
        ? 'Wandering Runesmith Notifier • Test Mode'
        : 'Wandering Runesmith Notifier • Auto Local Time',
    })
    .setTimestamp();

  return embed;
}

/**
 * Tombol toggle role ping Wandering Runesmith
 */
function buildRunesmithRoleRow() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(RUNESMITH_ROLE_BUTTON_ID)
      .setLabel('Get / Remove Runesmith Ping')
      .setStyle(ButtonStyle.Primary)
      .setEmoji('🔔'),
    new ButtonBuilder()
      .setCustomId(RUNESMITH_SCHEDULE_BUTTON_ID)
      .setLabel('View Runesmith Schedule')
      .setStyle(ButtonStyle.Secondary)
      .setEmoji('📅')
  );
}

/**
 * Embed sticky panel agar tombol ambil role tidak tenggelam di chat
 */
function buildRunesmithStickyEmbed() {
  const roleTag = config.runesmithRoleId ? `<@&${config.runesmithRoleId}>` : 'the Runesmith ping role';
  return new EmbedBuilder()
    .setTitle('🔔 Wandering Runesmith Ping Role')
    .setColor(0x9b59b6)
    .setDescription(
      `Click the button below to get or remove ${roleTag}.\n` +
      'You will be pinged **5 minutes before** and **when he appears** (stays 15 minutes).'
    )
    .setFooter({ text: 'Pinned at bottom so it never gets buried in chat' });
}

let stickyQueue = Promise.resolve();
let stickyDebounceTimer = null;
let isPostingSticky = false;
const recentNotifMessageIds = new Set();

/**
 * Menghapus pesan sticky lama (jika ada) dan mengirim ulang di posisi paling bawah channel
 */
function refreshRunesmithSticky(client, targetChannelId = null) {
  stickyQueue = stickyQueue
    .then(async () => {
      const existing = db.getStickyPanel(RUNESMITH_STICKY_KEY);
      const channelId = targetChannelId || existing?.channel_id;

      if (!channelId || channelId === STICKY_DISABLED_CHANNEL) {
        return null;
      }

      const channel = await client.channels.fetch(channelId).catch(() => null);
      if (!channel || !channel.isTextBased()) {
        logger.warn(`[RUNESMITH STICKY] Channel (${channelId}) tidak ditemukan atau bukan text channel.`);
        return null;
      }

      // Jangan hapus dan kirim ulang bila sticky sudah menjadi pesan terakhir.
      // Guard ini juga mencegah refresh berulang pada bot/send/notifier event.
      const latestMessages = await channel.messages.fetch({ limit: 1 }).catch(() => null);
      const latestMessageId = latestMessages?.first()?.id || channel.lastMessageId;
      if (
        existing?.channel_id === channelId &&
        existing?.message_id &&
        latestMessageId === existing.message_id
      ) {
        return existing.message_id;
      }

      // Hapus pesan sticky lama (baik di channel yang sama maupun saat dipindah ke channel baru)
      if (existing?.message_id && existing.channel_id && existing.channel_id !== STICKY_DISABLED_CHANNEL) {
        const prevChannel =
          existing.channel_id === channelId
            ? channel
            : await client.channels.fetch(existing.channel_id).catch(() => null);
        if (prevChannel && prevChannel.isTextBased()) {
          const prevMsg = await prevChannel.messages.fetch(existing.message_id).catch(() => null);
          if (prevMsg) {
            await prevMsg.delete().catch(() => {});
          }
        }
      }

      isPostingSticky = true;
      let sentMessage = null;
      try {
        sentMessage = await channel.send({
          embeds: [buildRunesmithStickyEmbed()],
          components: [buildRunesmithRoleRow()],
        });
        db.upsertStickyPanel(RUNESMITH_STICKY_KEY, channelId, sentMessage.id);
      } finally {
        isPostingSticky = false;
      }

      return sentMessage?.id || null;
    })
    .catch((err) => {
      logger.error('[RUNESMITH STICKY] Gagal memperbarui sticky panel:', err);
      return null;
    });

  return stickyQueue;
}

/**
 * Menjadwalkan refresh sticky panel dengan debounce agar tidak spam saat chat ramai
 */
function scheduleRunesmithStickyRefresh(client, channelId, delayMs = 2500) {
  if (stickyDebounceTimer) {
    clearTimeout(stickyDebounceTimer);
  }
  stickyDebounceTimer = setTimeout(() => {
    stickyDebounceTimer = null;
    refreshRunesmithSticky(client, channelId).catch(() => {});
  }, delayMs);
}

/**
 * Mematikan sticky panel dan menghapus pesan sticky terakhir jika masih ada
 */
function disableRunesmithSticky(client) {
  if (stickyDebounceTimer) {
    clearTimeout(stickyDebounceTimer);
    stickyDebounceTimer = null;
  }

  stickyQueue = stickyQueue
    .then(async () => {
      const existing = db.getStickyPanel(RUNESMITH_STICKY_KEY);
      if (existing?.message_id && existing.channel_id && existing.channel_id !== STICKY_DISABLED_CHANNEL) {
        const channel = await client.channels.fetch(existing.channel_id).catch(() => null);
        if (channel && channel.isTextBased()) {
          const msg = await channel.messages.fetch(existing.message_id).catch(() => null);
          if (msg) {
            await msg.delete().catch(() => {});
          }
        }
      }
      db.upsertStickyPanel(RUNESMITH_STICKY_KEY, STICKY_DISABLED_CHANNEL, null);
    })
    .catch((err) => {
      logger.error('[RUNESMITH STICKY] Gagal menonaktifkan sticky panel:', err);
    });

  return stickyQueue;
}

function shouldIgnoreStickyMessage(message) {
  if (isPostingSticky || !message?.guildId) return true;
  if (recentNotifMessageIds.has(message.id)) return true;
  const sticky = db.getStickyPanel(RUNESMITH_STICKY_KEY);
  if (!sticky || sticky.channel_id === STICKY_DISABLED_CHANNEL) return true;
  if (sticky.channel_id !== message.channelId) return true;
  if (sticky.message_id && sticky.message_id === message.id) return true;
  return false;
}

/**
 * Membangun Embed jadwal 5 kemunculan Wandering Runesmith berikutnya
 */
function buildRunesmithScheduleEmbed() {
  const visits = getUpcomingVisits(5);
  if (visits.length === 0) return null;

  const [first, ...rest] = visits;
  const statusLine = first.active
    ? `✦ **Here now!** Leaves <t:${first.end}:t> (<t:${first.end}:R>)`
    : `🔮 **Next visit:** <t:${first.start}:t> – <t:${first.end}:t> (<t:${first.start}:R>)`;

  const upcomingLines = [
    `1. <t:${first.start}:f> – <t:${first.end}:t> ${first.active ? '`(ACTIVE NOW)`' : `(<t:${first.start}:R>)`}`,
    ...rest.map((visit, idx) => `${idx + 2}. <t:${visit.start}:f> (<t:${visit.start}:R>)`),
  ];

  return new EmbedBuilder()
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
}

/**
 * Handler toggle role ping Wandering Runesmith (dipakai tombol & slash command)
 */
async function handleRunesmithScheduleButton(interaction) {
  const embed = buildRunesmithScheduleEmbed();
  if (!embed) {
    return interaction.reply({
      content: 'Failed to calculate upcoming Wandering Runesmith visits.',
      ephemeral: true,
    });
  }

  return interaction.reply({ embeds: [embed], ephemeral: true });
}

async function handleRunesmithRoleButton(interaction) {
  if (!interaction.inGuild()) {
    return interaction.reply({
      content: 'This action can only be used inside a Discord server.',
      ephemeral: true,
    });
  }

  const roleId = config.runesmithRoleId;
  if (!roleId || roleId.trim() === '') {
    return interaction.reply({
      content: '⚠️ Runesmith ping role is not configured yet (`RUNESMITH_ROLE_ID`).',
      ephemeral: true,
    });
  }

  const role = await interaction.guild.roles.fetch(roleId).catch(() => null);
  if (!role) {
    return interaction.reply({
      content: `❌ Role (\`${roleId}\`) was not found in this server.`,
      ephemeral: true,
    });
  }

  const botMember = interaction.guild.members.me;
  if (!botMember?.permissions?.has(PermissionFlagsBits.ManageRoles) || !role.editable) {
    return interaction.reply({
      content:
        '❌ Bot lacks permission to assign this role. Please ensure the bot has `Manage Roles` and its highest role is above the target role.',
      ephemeral: true,
    });
  }

  const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
  if (!member) {
    return interaction.reply({
      content: '❌ Could not find your server member profile.',
      ephemeral: true,
    });
  }

  const hasRole = member.roles.cache.has(roleId);
  if (hasRole) {
    await member.roles.remove(roleId, 'User toggled Runesmith ping role off');
    return interaction.reply({
      content: `🔕 Removed <@&${roleId}>. You will no longer be pinged for Wandering Runesmith.`,
      ephemeral: true,
    });
  }

  await member.roles.add(roleId, 'User toggled Runesmith ping role on');
  return interaction.reply({
    content: `🔔 Added <@&${roleId}>! You will be pinged **5 minutes before** and **when Wandering Runesmith appears**.`,
    ephemeral: true,
  });
}

/**
 * Mengirim notifikasi Wandering Runesmith ke channel tujuan
 */
async function sendRunesmithNotification(client, { visit, minutesBefore, nextVisit = null, isTest = false }) {
  const channelId = config.runesmithChannelId;
  if (!channelId || channelId.trim() === '') {
    logger.warn('RUNESMITH_CHANNEL_ID / RAID_REMINDER_CHANNEL_ID belum dikonfigurasi di .env');
    return false;
  }

  try {
    const channel = await client.channels.fetch(channelId).catch(() => null);
    if (!channel || !channel.isTextBased()) {
      logger.error(`Channel notifikasi Runesmith (${channelId}) tidak ditemukan atau bukan text channel.`);
      return false;
    }

    const roleMention = config.runesmithRoleId ? `<@&${config.runesmithRoleId}>` : '@everyone';
    const embed = buildRunesmithNotificationEmbed({ visit, minutesBefore, nextVisit, isTest });
    const sticky = db.getStickyPanel(RUNESMITH_STICKY_KEY);
    const hasStickyInSameChannel = sticky && sticky.channel_id === channel.id;

    const sentNotif = await channel.send({
      content: roleMention,
      embeds: [embed],
      components: hasStickyInSameChannel ? [] : [buildRunesmithRoleRow()],
    });

    if (sentNotif?.id) {
      recentNotifMessageIds.add(sentNotif.id);
      if (recentNotifMessageIds.size > 20) {
        const oldest = recentNotifMessageIds.values().next().value;
        recentNotifMessageIds.delete(oldest);
      }
    }

    if (hasStickyInSameChannel) {
      if (stickyDebounceTimer) {
        clearTimeout(stickyDebounceTimer);
        stickyDebounceTimer = null;
      }
      await refreshRunesmithSticky(client, channel.id);
    }

    logger.info(
      `[RUNESMITH NOTIF] ${isTest ? '[TEST] ' : ''}Notifikasi (${minutesBefore}m) berhasil dikirim ke #${channel.name}`
    );
    return true;
  } catch (error) {
    logger.error('Gagal mengirim notifikasi Wandering Runesmith:', error);
    return false;
  }
}

/**
 * Menghapus cache alert block lama agar tidak membebani memori tanpa menghilangkan alert aktif
 */
function pruneOldAlerts(currentBlockId) {
  if (sentAlerts.size <= 100) return;
  for (const key of sentAlerts) {
    const blockId = Number(key.split('_')[0]);
    if (Number.isFinite(blockId) && blockId < currentBlockId - 2) {
      sentAlerts.delete(key);
    }
  }
}

/**
 * Pengecekan berkala jadwal Wandering Runesmith (dijalankan tiap 20 detik)
 */
async function checkUpcomingRunesmith(client, nowMs = Date.now()) {
  const visits = getUpcomingVisits(3, nowMs);
  if (visits.length === 0) return;

  for (let i = 0; i < Math.min(visits.length, 2); i++) {
    const visit = visits[i];
    const nextVisit = visits[i + 1] || null;
    const targetMs = visit.start * 1000;

    for (const mins of REMINDER_MINUTES) {
      const triggerMs = targetMs - mins * 60 * 1000;
      const diffMs = nowMs - triggerMs;

      // Window toleransi pengecekan: 0 sampai 45 detik setelah waktu pemicu
      if (diffMs >= 0 && diffMs < 45000) {
        const alertKey = `${visit.id}_${mins}m`;
        if (!sentAlerts.has(alertKey)) {
          sentAlerts.add(alertKey);
          await sendRunesmithNotification(client, {
            visit,
            minutesBefore: mins,
            nextVisit,
            isTest: false,
          });
        }
      }
    }
  }

  pruneOldAlerts(visits[0].id);
}

let schedulerInterval = null;

function startRunesmithScheduler(client) {
  if (schedulerInterval) {
    clearInterval(schedulerInterval);
  }

  logger.info('[RUNESMITH SCHEDULER] Background scheduler Wandering Runesmith diaktifkan (interval 20 detik).');

  // Pastikan sticky role button aktif di channel Runesmith (pindahkan jika masih berada di channel lama)
  const existingSticky = db.getStickyPanel(RUNESMITH_STICKY_KEY);
  const initialStickyChannelId = config.runesmithChannelId
    || existingSticky?.channel_id
    || null;

  if (initialStickyChannelId && initialStickyChannelId !== STICKY_DISABLED_CHANNEL) {
    refreshRunesmithSticky(client, initialStickyChannelId).catch((err) =>
      logger.error('Error saat initial Runesmith sticky check:', err)
    );
  }

  checkUpcomingRunesmith(client).catch((err) =>
    logger.error('Error saat initial Runesmith check:', err)
  );
  schedulerInterval = setInterval(() => {
    checkUpcomingRunesmith(client).catch((err) =>
      logger.error('Error saat running Runesmith check:', err)
    );
  }, 20000);
}

module.exports = {
  RUNESMITH_SCHEDULE,
  RUNESMITH_ROLE_BUTTON_ID,
  RUNESMITH_SCHEDULE_BUTTON_ID,
  RUNESMITH_STICKY_KEY,
  REMINDER_MINUTES,
  getVisitForBlock,
  getUpcomingVisits,
  buildRunesmithNotificationEmbed,
  buildRunesmithScheduleEmbed,
  buildRunesmithRoleRow,
  buildRunesmithStickyEmbed,
  refreshRunesmithSticky,
  scheduleRunesmithStickyRefresh,
  disableRunesmithSticky,
  shouldIgnoreStickyMessage,
  handleRunesmithScheduleButton,
  handleRunesmithRoleButton,
  sendRunesmithNotification,
  checkUpcomingRunesmith,
  startRunesmithScheduler,
};
